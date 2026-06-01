import { create } from 'zustand'

let idc = 1
const nid = () => idc++

// Scene = list of editable OBJECTS.
//   object = { id, type, name, visible, polys, props }
//     type:  'stroke' | 'line' | 'rect' | 'ellipse' | 'polygon' | 'text' | 'image'
//     polys: array of polylines, each [[xMM,yMM], ...], in bed mm space (Y down)
//     props: type-specific params kept for re-editing (e.g. text string, polygon sides)
// GCode/preview flip Y at export per settings.flipY.

export const useStore = create((set, get) => ({
  // --- bed / machine ---
  bedW: 200,
  bedH: 200,
  setBed: (bedW, bedH) => set({ bedW, bedH }),

  // --- gcode settings ---
  settings: {
    feed: 1500,
    travelFeed: 3000,
    penDownCmd: 'M3 S90',
    penUpCmd: 'M3 S0',
    penDelay: 0.3,
    flipY: true,
    decimals: 3,
  },
  setSettings: (patch) => set((s) => ({ settings: { ...s.settings, ...patch } })),

  // --- objects ---
  objects: [],
  selectedId: null,

  // --- undo/redo history (snapshots of `objects`) ---
  past: [],
  future: [],
  _snapshot: () =>
    set((s) => ({ past: [...s.past, s.objects].slice(-50), future: [] })),
  pushHistory: () => get()._snapshot(), // call once before a batch of silent edits
  canUndo: () => get().past.length > 0,
  canRedo: () => get().future.length > 0,
  undo: () => set((s) => {
    if (!s.past.length) return {}
    const prev = s.past[s.past.length - 1]
    return { objects: prev, past: s.past.slice(0, -1), future: [...s.future, s.objects], selectedId: null }
  }),
  redo: () => set((s) => {
    if (!s.future.length) return {}
    const next = s.future[s.future.length - 1]
    return { objects: next, future: s.future.slice(0, -1), past: [...s.past, s.objects], selectedId: null }
  }),

  addObject: (obj) => {
    get()._snapshot()
    const id = nid()
    set((s) => ({
      objects: [...s.objects, { id, visible: true, props: {}, name: obj.type, ...obj }],
      selectedId: id,
    }))
    return id
  },
  // add many at once (image trace / text glyphs) as ONE grouped object
  addGroup: (polys, type, name, props = {}) => {
    const valid = polys.filter((p) => p && p.length >= 2)
    if (!valid.length) return null
    return get().addObject({ type, name: name || type, polys: valid, props })
  },
  updateObject: (id, patch) => {
    get()._snapshot()
    set((s) => ({ objects: s.objects.map((o) => (o.id === id ? { ...o, ...patch } : o)) }))
  },
  // mutate without pushing history (live preview / slider drag)
  updateObjectSilent: (id, patch) =>
    set((s) => ({ objects: s.objects.map((o) => (o.id === id ? { ...o, ...patch } : o)) })),
  removeObject: (id) => {
    get()._snapshot()
    set((s) => ({
      objects: s.objects.filter((o) => o.id !== id),
      selectedId: s.selectedId === id ? null : s.selectedId,
    }))
  },
  duplicateObject: (id) => {
    const o = get().objects.find((x) => x.id === id)
    if (!o) return
    const polys = o.polys.map((p) => p.map(([x, y]) => [x + 5, y + 5]))
    get().addObject({ type: o.type, name: o.name + '-copy', polys, props: { ...o.props } })
  },
  clear: () => { get()._snapshot(); set({ objects: [], selectedId: null }) },
  select: (id) => set({ selectedId: id }),

  // --- editor ---
  tool: 'select', // select | draw | line | rect | ellipse | polygon
  setTool: (tool) => set({ tool, selectedId: tool === 'select' ? get().selectedId : null }),
  polySides: 5, // for polygon tool
  setPolySides: (n) => set({ polySides: Math.max(3, n | 0) }),
}))
