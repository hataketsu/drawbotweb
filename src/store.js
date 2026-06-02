import { create } from 'zustand'
import { persist } from 'zustand/middleware'

let idc = 1
const nid = () => idc++

// Scene = list of editable OBJECTS.
//   object = { id, type, name, visible, polys, props }
//     type:  'stroke' | 'line' | 'rect' | 'ellipse' | 'polygon' | 'text' | 'image'
//     polys: array of polylines, each [[xMM,yMM], ...], in bed mm space (Y down)
//     props: type-specific params kept for re-editing (e.g. text string, polygon sides)
// GCode/preview flip Y at export per settings.flipY.

export const useStore = create(persist((set, get) => ({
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
    penDelay: 0.5, // dwell (s) after pen up/down — must exceed servo travel time
    flipX: false,
    flipY: true,
    decimals: 3,
    penWidth: 0.4,  // mm — nib width; used for solid fill spacing (PCB etch-resist)
    svVel: 100,     // server: draw speed mm/s
    svAccel: 1000,  // server: accel mm/s^2
    svTravel: 120,  // server: pen-up travel speed mm/s
    svSettle: 150,  // server: servo settle hold (ms) after pen up/down
    svSimplify: 0.05, // server: path simplify tolerance mm (0 = exact, for PCB)
    svJoin: 0.3,    // server: merge endpoints within mm (lower = won't bridge close traces)
    svPasses: 1,    // server: redraw the whole job N times (darker/solid etch-resist)
    jogStep: 10,    // mm per jog button press
    jogFeed: 2000,  // mm/min jog speed
    penDownIdle: true, // drop pen when machine goes Idle (job finished)
    returnHome: false, // move to X0 Y0 after job
    waitPenIdle: true, // wait for Idle before each pen change (fixes drag, but slower)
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

  // erase everything inside a rectangle (mm). Splits polylines, drops emptied objects.
  eraseRegion: (x0, y0, x1, y1) => {
    const xmin = Math.min(x0, x1), xmax = Math.max(x0, x1)
    const ymin = Math.min(y0, y1), ymax = Math.max(y0, y1)
    get()._snapshot()
    set((s) => ({
      objects: s.objects.flatMap((o) => {
        const out = []
        let cur = []
        for (const poly of o.polys) {
          cur = []
          for (const [x, y] of poly) {
            const inside = x >= xmin && x <= xmax && y >= ymin && y <= ymax
            if (inside) { if (cur.length >= 2) out.push(cur); cur = [] }
            else cur.push([x, y])
          }
          if (cur.length >= 2) out.push(cur)
        }
        return out.length ? [{ ...o, polys: out }] : []
      }),
      selectedId: null,
    }))
  },
  select: (id) => set({ selectedId: id }),

  // --- editor ---
  tool: 'select', // select | draw | line | rect | ellipse | polygon
  setTool: (tool) => set({ tool, selectedId: tool === 'select' ? get().selectedId : null }),
  polySides: 5, // for polygon tool
  setPolySides: (n) => set({ polySides: Math.max(3, n | 0) }),
  lockAspect: true, // size controls: keep W/H ratio
  setLockAspect: (v) => set({ lockAspect: !!v }),

  // controller backend: 'grbl' (Web Serial) or 'server' (Python host via WebSocket)
  controllerMode: 'grbl',
  serverUrl: 'ws://127.0.0.1:8765',
  setControllerMode: (m) => set({ controllerMode: m }),
  setServerUrl: (u) => set({ serverUrl: u }),
}), {
  name: 'drawbot-settings',
  version: 1,
  // persist settings + the current drawing (objects). Never the undo/redo history.
  partialize: (s) => ({ settings: s.settings, bedW: s.bedW, bedH: s.bedH, polySides: s.polySides, lockAspect: s.lockAspect, controllerMode: s.controllerMode, serverUrl: s.serverUrl, objects: s.objects }),
  merge: (persisted, current) => ({ ...current, ...persisted, settings: { ...current.settings, ...(persisted?.settings || {}) } }),
  onRehydrateStorage: () => (state) => {
    // resume the id counter past any restored objects so new ids don't collide
    if (state?.objects?.length) idc = Math.max(...state.objects.map((o) => o.id)) + 1
  },
}))
