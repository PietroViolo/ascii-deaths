import Papa from 'papaparse'
import { rasterizeCountries } from './countries.js'

/**
 * Config
 */
const CONFIG = {
    dataUrl: './data/deaths_day.csv',      // one day of deaths, built by Scripts/deaths_day.py
    countriesUrl: './data/countries-50m.json',
    label: 'deaths',
    duration: 60,          // seconds on screen for one full day (1 s = 24 real minutes)
    spinSpeed: 0.03,       // globe auto-rotation at normal zoom, radians per second
    startLongitude: 70,    // longitude facing the viewer at start (degrees east)
    startTilt: 0.35,       // radians; positive shows more of the northern hemisphere
    skullLife: 1.1,        // seconds a skull stays visible
    skullRise: 1.6,        // how many text rows a skull floats upward
    skullGrowth: 0.6,      // how much skulls grow with the zoom: 0 = fixed size, 1 = same size relative to the map
    skullMaxScale: 3,      // ...but never more than this many times their normal size
    cellsAcross: 125,      // detail: roughly how many character rows fit in the shorter screen side
    maxZoom: 12,
}

// U+2620 skull and crossbones; U+FE0E asks for the plain text glyph (not a colour emoji) so it can be drawn red
const SYMBOL = '☠︎'

/**
 * Look: white background, land in dark dense characters, water as light blue-grey dots.
 * Ramps run from little ink to a lot of ink.
 */
const LAND_RAMP = '-=+*#%@'
const OCEAN_RAMP = ':..' // night side -> full sun (only used when SHADING is on)
const LAND_GREYS = [150, 120, 90, 60, 36, 20] // little ink -> a lot of ink
const WATER_RGB = [159, 176, 196] // light blue-grey
const WATER_SHADES = [0.78, 0.85, 0.92, 1] // night side -> full sun
const PALETTE = [
    ...LAND_GREYS.map((v) => `rgb(${v},${v},${v})`),
    ...WATER_SHADES.map((k) => `rgb(${WATER_RGB.map((v) => Math.round(v * k)).join(',')})`),
]
const WATER_COLOR0 = LAND_GREYS.length // palette index of the first water shade
const COLORS = {
    background: '#ffffff',
    rim: '#c9d0d9',
    star: ['#d9dde3', '#c3c9d1', '#aab1bb'],
    death: '#e0001b',
    deathHalo: 'rgba(255, 255, 255, 0.95)', // keeps each skull readable on dense land
}
const SHADING = false // true: light from the upper left with a darker night side; false: evenly lit
const GLOW = 0 // soft glow around the characters; only useful on a dark background
const STARS = false // starfield around the globe; only useful on a dark background
const FONT_STACK = '"Courier New", Courier, monospace'

/**
 * Regions for the menu on the left. `code` matches the continent column in deaths_day.csv
 * (UN regions: Central America and the Caribbean are in North America, Russia in Europe).
 * lon / lat is where the camera points, zoom how close it gets.
 */
const REGIONS = [
    { code: 0, name: 'World' },
    { code: 1, name: 'Africa', lon: 18, lat: 3, zoom: 1.55 },
    { code: 2, name: 'Asia', lon: 92, lat: 32, zoom: 1.3 },
    { code: 3, name: 'Europe', lon: 22, lat: 53, zoom: 2.1 },
    { code: 4, name: 'North America', lon: -98, lat: 36, zoom: 1.5 },
    { code: 5, name: 'South America', lon: -60, lat: -17, zoom: 1.75 },
    { code: 6, name: 'Oceania', lon: 147, lat: -24, zoom: 1.8 },
]

/**
 * Canvas
 */
const canvas = document.querySelector('canvas.ascii')
const ctx = canvas.getContext('2d')

const view = {
    width: 0, height: 0, pixelRatio: 1,
    fontSize: 8, cellW: 5, cellH: 8, cols: 0, rows: 0,
    radius: 0, cx: 0, cy: 0,
}

function resize() {
    view.width = window.innerWidth
    view.height = window.innerHeight
    view.pixelRatio = Math.min(window.devicePixelRatio || 1, 2)

    canvas.width = Math.floor(view.width * view.pixelRatio)
    canvas.height = Math.floor(view.height * view.pixelRatio)
    canvas.style.width = `${view.width}px`
    canvas.style.height = `${view.height}px`
    ctx.setTransform(view.pixelRatio, 0, 0, view.pixelRatio, 0, 0)

    const minSide = Math.min(view.width, view.height)
    view.fontSize = Math.max(6, Math.min(10, Math.round(minSide / CONFIG.cellsAcross)))
    ctx.font = `${view.fontSize}px ${FONT_STACK}`
    view.cellW = ctx.measureText('M').width
    view.cellH = view.fontSize
    view.cols = Math.ceil(view.width / view.cellW)
    view.rows = Math.ceil(view.height / view.cellH)
    view.cx = view.width / 2
    view.cy = view.height / 2 + view.cellH
    buildSkullSprite()
    sizeLayers()
}
window.addEventListener('resize', resize)

/**
 * Globe state + interaction (drag to rotate, wheel / pinch / buttons to zoom)
 */
function degToRad(deg) { return (deg * Math.PI) / 180 }

const globe = {
    spin: -degToRad(CONFIG.startLongitude),
    tilt: CONFIG.startTilt,
    zoom: 1,
}

function setZoom(z) {
    globe.zoom = Math.max(0.6, Math.min(CONFIG.maxZoom, z))
}

/**
 * Camera flights: ease spin / tilt / zoom to a target over ~1.4 s.
 * Any drag, pinch or wheel cancels the flight so the user stays in control.
 */
let flight = null

function flyTo(target, duration = 1400) {
    // take the short way round
    let spin = target.spin
    while (spin - globe.spin > Math.PI) spin -= 2 * Math.PI
    while (spin - globe.spin < -Math.PI) spin += 2 * Math.PI
    flight = {
        start: performance.now(),
        duration,
        from: { spin: globe.spin, tilt: globe.tilt, zoom: globe.zoom },
        to: { spin, tilt: target.tilt, zoom: target.zoom },
    }
}

function updateFlight(now) {
    if (!flight) return
    const p = Math.min(1, (now - flight.start) / flight.duration)
    const e = p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2 // ease in-out cubic
    const { from, to } = flight
    globe.spin = from.spin + (to.spin - from.spin) * e
    globe.tilt = from.tilt + (to.tilt - from.tilt) * e
    // interpolate zoom geometrically so zooming in and out feel the same
    globe.zoom = from.zoom * Math.pow(to.zoom / from.zoom, e)
    if (p >= 1) flight = null
}

const pointers = new Map()
let pinchStart = null

canvas.addEventListener('pointerdown', (e) => {
    flight = null
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY })
    canvas.setPointerCapture(e.pointerId)
    if (pointers.size === 2) {
        const [a, b] = [...pointers.values()]
        pinchStart = { dist: Math.hypot(a.x - b.x, a.y - b.y), zoom: globe.zoom }
    }
})
canvas.addEventListener('pointermove', (e) => {
    const prev = pointers.get(e.pointerId)
    if (!prev) return
    const cur = { x: e.clientX, y: e.clientY }
    pointers.set(e.pointerId, cur)

    if (pointers.size >= 2 && pinchStart) {
        const [a, b] = [...pointers.values()]
        const dist = Math.hypot(a.x - b.x, a.y - b.y)
        setZoom(pinchStart.zoom * (dist / pinchStart.dist))
        return
    }
    const k = 1 / (view.radius || 1)
    globe.spin += (cur.x - prev.x) * k
    globe.tilt = Math.max(-1.4, Math.min(1.4, globe.tilt + (cur.y - prev.y) * k))
})
const endPointer = (e) => {
    pointers.delete(e.pointerId)
    if (pointers.size < 2) pinchStart = null
}
canvas.addEventListener('pointerup', endPointer)
canvas.addEventListener('pointercancel', endPointer)
canvas.addEventListener('wheel', (e) => {
    e.preventDefault()
    flight = null
    setZoom(globe.zoom * Math.exp(-e.deltaY * 0.0015))
}, { passive: false })

document.querySelector('[data-zoom="in"]').addEventListener('click', () => { flight = null; setZoom(globe.zoom * 1.5) })
document.querySelector('[data-zoom="out"]').addEventListener('click', () => { flight = null; setZoom(globe.zoom / 1.5) })

/**
 * Map data, sampled at high resolution so zooming in stays sharp
 * - countries-50m.json (Natural Earth via world-atlas) -> crisp land / ocean outline
 * - day.jpg colours -> terrain class (water, forest, grassland, dry land, desert, ice)
 *   and brightness for a little texture inside each class
 */
const MAP_W = 4096
const MAP_H = 2048
let terrainClass = null
let terrain = null

function loadImage(src) {
    return new Promise((resolve, reject) => {
        const img = new Image()
        img.onload = () => resolve(img)
        img.onerror = reject
        img.src = src
    })
}

const mapReady = Promise.all([
    fetch(CONFIG.countriesUrl).then((r) => r.json()),
    loadImage('./earth/day.jpg'),
]).then(([topology, dayImg]) => {
    const { ids } = rasterizeCountries(topology, MAP_W, MAP_H)

    const c = document.createElement('canvas')
    c.width = MAP_W
    c.height = MAP_H
    const cctx = c.getContext('2d', { willReadFrequently: true })
    cctx.drawImage(dayImg, 0, 0, MAP_W, MAP_H)
    const day = cctx.getImageData(0, 0, MAP_W, MAP_H).data
    terrain = new Uint8Array(MAP_W * MAP_H)
    terrainClass = new Uint8Array(MAP_W * MAP_H)
    for (let i = 0; i < MAP_W * MAP_H; i++) {
        const r = day[i * 4], g = day[i * 4 + 1], b = day[i * 4 + 2]
        const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255
        terrain[i] = lum * 255
        terrainClass[i] = classify(ids[i] !== 0, r, g, b, lum)
    }
})

// Rules tuned on the Blue Marble texture in static/earth/day.jpg
function classify(isLand, r, g, b, lum) {
    const water = b > 80 ? 1 : 0 // shallow seas are lighter blue in the texture
    if (!isLand) return water
    if (lum < 0.035 || (b > r * 1.6 && b > g * 1.25)) return water // lakes inside countries
    if (lum > 0.58 && Math.max(r, g, b) - Math.min(r, g, b) < 45) return 6 // ice and snow
    if (r >= 150 && r > b * 1.45 && lum > 0.5) return 5 // desert sand
    if (r > g * 1.08 && lum > 0.22) return 4 // dry land: steppe, savanna, rock
    if (g > r * 1.2 && lum < 0.25) return 2 // forest
    return 3 // grassland and farmland
}

function mapIndex(lat, lon) {
    let x = Math.floor(((lon + Math.PI) / (2 * Math.PI)) * MAP_W) % MAP_W
    if (x < 0) x += MAP_W
    const y = Math.min(MAP_H - 1, Math.max(0, Math.floor(((Math.PI / 2 - lat) / Math.PI) * MAP_H)))
    return y * MAP_W + x
}

/**
 * Projection helpers
 * Globe space: x = cos(lat) sin(lon), y = sin(lat), z = cos(lat) cos(lon)
 * View = tilt(X axis) * spin(Y axis) * globe
 */
const light = normalize([-0.45, 0.4, 0.8])

function normalize(v) {
    const l = Math.hypot(v[0], v[1], v[2])
    return [v[0] / l, v[1] / l, v[2] / l]
}

/**
 * Deaths data: every death is kept in all*, sorted by time; ev* hold the
 * selected region's deaths (a filtered copy), which is what plays and counts.
 */
const all = { time: null, x: null, y: null, z: null, continent: null, count: 0 }
let evTime = new Float32Array(0)
let evX = new Float32Array(0)
let evY = new Float32Array(0)
let evZ = new Float32Array(0)
let evCount = 0

const dataReady = new Promise((resolve) => {
    Papa.parse(CONFIG.dataUrl, {
        download: true,
        header: true,
        skipEmptyLines: true,
        dynamicTyping: true,
        complete: (results) => {
            const list = []
            const seen = new Set() // older CSVs from the R pipeline contain exact duplicate rows
            for (const row of results.data) {
                const lon = row.longitude
                const lat = row.latitude
                const time = row.time
                if (!(lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180 && time >= 0)) continue
                const key = `${lon}|${lat}|${time}`
                if (seen.has(key)) continue
                seen.add(key)
                list.push([time, lon, lat, row.continent | 0])
            }
            list.sort((a, b) => a[0] - b[0])

            const n = list.length
            all.count = n
            all.time = new Float32Array(n)
            all.x = new Float32Array(n)
            all.y = new Float32Array(n)
            all.z = new Float32Array(n)
            all.continent = new Uint8Array(n)
            list.forEach(([time, lon, lat, continent], i) => {
                const la = degToRad(lat)
                const lo = degToRad(lon)
                all.time[i] = time
                all.x[i] = Math.cos(la) * Math.sin(lo)
                all.y[i] = Math.sin(la)
                all.z[i] = Math.cos(la) * Math.cos(lo)
                all.continent[i] = continent
            })
            resolve()
        },
    })
})

/**
 * HUD
 */
const hud = {
    elapsed: document.querySelector('[data-hud="elapsed"]'),
    count: document.querySelector('[data-hud="count"]'),
    bar: document.querySelector('[data-hud="bar"]'),
    status: document.querySelector('[data-hud="status"]'),
    region: document.querySelector('[data-hud="region"]'),
    regions: document.querySelector('[data-hud="regions"]'),
    restart: document.querySelector('[data-hud="restart"]'),
}
const BAR_WIDTH = 24 // one # per hour

function updateHud(t, count) {
    const dayMinutes = Math.min(1440, Math.floor((t / CONFIG.duration) * 1440))
    const hh = Math.floor(dayMinutes / 60)
    const mm = dayMinutes % 60
    hud.elapsed.textContent = `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')} / 24:00`
    hud.count.textContent = count.toLocaleString('en-US')
    const filled = Math.min(BAR_WIDTH, Math.floor((t / CONFIG.duration) * BAR_WIDTH))
    hud.bar.textContent = '[' + '#'.repeat(filled) + '.'.repeat(BAR_WIDTH - filled) + ']'
}

/**
 * Timeline: deaths [firstVisible, nextEvent) are on screen
 */
let startTime = performance.now()
let running = false
let nextEvent = 0
let firstVisible = 0

function restart() {
    startTime = performance.now()
    nextEvent = 0
    firstVisible = 0
    hud.status.textContent = ''
}
hud.restart.addEventListener('click', restart)

/**
 * Region selection: filter the deaths, restart the day, fly the camera there
 */
let region = REGIONS[0]
const regionButtons = []

function selectRegion(next) {
    region = next
    const keep = []
    for (let i = 0; i < all.count; i++) {
        if (next.code === 0 || all.continent[i] === next.code) keep.push(i)
    }
    evCount = keep.length
    evTime = new Float32Array(evCount)
    evX = new Float32Array(evCount)
    evY = new Float32Array(evCount)
    evZ = new Float32Array(evCount)
    keep.forEach((src, i) => {
        evTime[i] = all.time[src]
        evX[i] = all.x[src]
        evY[i] = all.y[src]
        evZ[i] = all.z[src]
    })

    hud.region.textContent = next.name
    for (const { button, r } of regionButtons) {
        const on = r === next
        button.textContent = `${on ? '[x]' : '[ ]'} ${r.name}`
        button.setAttribute('aria-pressed', String(on))
    }
    restart()

    if (next.code === 0) {
        flyTo({ spin: globe.spin, tilt: CONFIG.startTilt, zoom: 1 })
    } else {
        flyTo({ spin: -degToRad(next.lon), tilt: degToRad(next.lat), zoom: next.zoom })
    }
}

for (const r of REGIONS) {
    const button = document.createElement('button')
    button.type = 'button'
    button.addEventListener('click', () => { if (running) selectRegion(r) })
    hud.regions.appendChild(button)
    regionButtons.push({ button, r })
}

/**
 * Globe rendering: one character per cell, land in greys and water in dim blue, shaded by sunlight.
 * Characters are batched into one string per colour per row (spaces elsewhere),
 * so a row costs one fillText per colour it contains.
 */
let rowColor = new Uint8Array(0)
let rowChar = new Uint16Array(0)
let rowBuf = new Uint16Array(0)
const SPACE = 32
const DOT = '.'.charCodeAt(0)
const RAMP_CODES = [...LAND_RAMP].map((ch) => ch.charCodeAt(0))
const OCEAN_CODES = [...OCEAN_RAMP].map((ch) => ch.charCodeAt(0))
const RIM_COLOR = 255
const colorUsed = new Uint8Array(PALETTE.length)

function drawGlobe(g, cs, ss, ct, st) {
    const { cellW, cellH, cx, cy } = view
    const R = view.radius
    const margin = 1.06

    const c0 = Math.max(0, Math.floor((cx - R * margin) / cellW))
    const c1 = Math.min(view.cols - 1, Math.ceil((cx + R * margin) / cellW))
    const r0 = Math.max(0, Math.floor((cy - R * margin) / cellH))
    const r1 = Math.min(view.rows - 1, Math.ceil((cy + R * margin) / cellH))
    if (c1 < c0 || r1 < r0) return
    const w = c1 - c0 + 1
    if (rowColor.length < w) {
        rowColor = new Uint8Array(w)
        rowChar = new Uint16Array(w)
        rowBuf = new Uint16Array(w)
    }

    g.textBaseline = 'top'
    g.font = `bold ${view.fontSize}px ${FONT_STACK}`
    const rimOuter = 1.05 * 1.05
    const x = c0 * cellW
    const nRamp = RAMP_CODES.length

    for (let r = r0; r <= r1; r++) {
        colorUsed.fill(0)
        let rimUsed = false
        const ny = -((r + 0.5) * cellH - cy) / R
        for (let c = c0; c <= c1; c++) {
            const k = c - c0
            const nx = ((c + 0.5) * cellW - cx) / R
            const d2 = nx * nx + ny * ny
            if (d2 > 1) {
                if (d2 < rimOuter && ((r + c) & 1) === 0) {
                    rowColor[k] = RIM_COLOR
                    rowChar[k] = DOT
                    rimUsed = true
                } else {
                    rowChar[k] = SPACE
                    rowColor[k] = RIM_COLOR
                }
                continue
            }
            const nz = Math.sqrt(1 - d2)

            // view -> globe (inverse tilt, then inverse spin)
            const gy = ny * ct + nz * st
            const z1 = -ny * st + nz * ct
            const gx = nx * cs - z1 * ss
            const gz = nx * ss + z1 * cs

            const lat = Math.asin(gy > 1 ? 1 : gy < -1 ? -1 : gy)
            const lon = Math.atan2(gx, gz)
            const idx = mapIndex(lat, lon)

            const sun = SHADING ? Math.max(0, nx * light[0] + ny * light[1] + nz * light[2]) : 1
            const shade = 0.3 + 0.7 * sun // 0.3 (night side) .. 1 (full sun)
            let color, code

            if (terrainClass[idx] <= 1) {
                // water (sea, and lakes inside countries)
                const level = sun < 0.12 ? 0 : sun < 0.38 ? 1 : sun < 0.68 ? 2 : 3
                color = WATER_COLOR0 + level
                code = OCEAN_CODES[sun < 0.25 ? 0 : sun < 0.55 ? 1 : 2]
            } else {
                // land: dense dark ink, a little lighter over deserts (and in the sun, if SHADING)
                const sunLift = SHADING ? 0.25 * (shade - 0.3) / 0.7 : 0
                const ink = 0.72 + 0.28 * (1 - terrain[idx] / 255) - sunLift
                let ch = Math.floor((ink - 0.2) / 0.8 * nRamp)
                ch = ch < 0 ? 0 : ch >= nRamp ? nRamp - 1 : ch
                let grey = Math.floor((ink - 0.2) / 0.8 * LAND_GREYS.length)
                grey = grey < 0 ? 0 : grey >= LAND_GREYS.length ? LAND_GREYS.length - 1 : grey
                color = grey
                code = RAMP_CODES[ch]
            }

            rowColor[k] = color
            rowChar[k] = code
            colorUsed[color] = 1
        }

        const y = r * cellH
        for (let color = 0; color < PALETTE.length; color++) {
            if (colorUsed[color]) drawRowColor(g, color, PALETTE[color], w, x, y)
        }
        if (rimUsed) drawRowColor(g, RIM_COLOR, COLORS.rim, w, x, y)
    }
}

function drawRowColor(g, color, style, w, x, y) {
    for (let k = 0; k < w; k++) rowBuf[k] = rowColor[k] === color ? rowChar[k] : SPACE
    g.fillStyle = style
    g.fillText(String.fromCharCode.apply(null, rowBuf.subarray(0, w)), x, y)
}

/**
 * The globe is drawn into its own canvas (with its glow) and only redrawn when it has
 * moved by a fraction of a character; in between, that picture is reused. On a
 * character grid nothing visibly changes in between, and a still globe (a chosen
 * continent) then costs almost nothing per frame.
 *
 * Glow: shrink the globe into a small canvas and add it back on top, enlarged.
 * The enlargement blurs it, which gives the soft halo around the characters.
 */
const layer = { canvas: document.createElement('canvas'), ctx: null, key: null }
layer.ctx = layer.canvas.getContext('2d')
const glow = { canvas: document.createElement('canvas'), ctx: null }
glow.ctx = glow.canvas.getContext('2d')
const REDRAW_FRACTION = 0.3 // redraw once any part of the map moved this much of a character

/**
 * Stars: a sparse, fixed sprinkle of characters in the black around the globe
 */
let stars = []

function placeStars() {
    stars = []
    let seed = 7
    const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647)
    const count = Math.round(view.cols * view.rows * 0.004)
    for (let i = 0; i < count; i++) {
        const roll = rand()
        stars.push({
            c: Math.floor(rand() * view.cols),
            r: Math.floor(rand() * view.rows),
            ch: roll < 0.7 ? '.' : roll < 0.92 ? '+' : '*',
            tone: roll < 0.55 ? 0 : roll < 0.9 ? 1 : 2,
        })
    }
}

function drawStars(g) {
    const R2 = (view.radius * 1.08) ** 2
    g.textBaseline = 'top'
    g.font = `${view.fontSize}px ${FONT_STACK}`
    for (const st of stars) {
        const x = st.c * view.cellW
        const y = st.r * view.cellH
        const dx = x + view.cellW / 2 - view.cx
        const dy = y + view.cellH / 2 - view.cy
        if (dx * dx + dy * dy < R2) continue // hidden behind the globe
        g.fillStyle = COLORS.star[st.tone]
        g.fillText(st.ch, x, y)
    }
}

function sizeLayers() {
    placeStars()
    layer.canvas.width = canvas.width
    layer.canvas.height = canvas.height
    layer.ctx.setTransform(view.pixelRatio, 0, 0, view.pixelRatio, 0, 0)
    layer.key = null
    glow.canvas.width = Math.max(1, Math.ceil(view.width / 4))
    glow.canvas.height = Math.max(1, Math.ceil(view.height / 4))
}

function globeMoved() {
    const k = layer.key
    if (!k) return true
    const R = view.radius
    const step = REDRAW_FRACTION * Math.min(view.cellW, view.cellH)
    let dSpin = Math.abs(globe.spin - k.spin) % (2 * Math.PI)
    if (dSpin > Math.PI) dSpin = 2 * Math.PI - dSpin
    return dSpin * R > step
        || Math.abs(globe.tilt - k.tilt) * R > step
        || Math.abs(R - k.radius) > step
}

function renderGlobeLayer(cs, ss, ct, st) {
    const g = layer.ctx
    g.save()
    g.setTransform(1, 0, 0, 1, 0, 0)
    g.clearRect(0, 0, layer.canvas.width, layer.canvas.height)
    g.restore()
    if (STARS) drawStars(g)
    drawGlobe(g, cs, ss, ct, st)

    if (GLOW > 0) {
        const h = glow.ctx
        h.globalCompositeOperation = 'copy'
        if ('filter' in h) h.filter = 'blur(1.5px)'
        h.drawImage(layer.canvas, 0, 0, glow.canvas.width, glow.canvas.height)
        g.save()
        g.globalCompositeOperation = 'lighter'
        g.globalAlpha = GLOW
        g.imageSmoothingEnabled = true
        g.drawImage(glow.canvas, 0, 0, view.width, view.height)
        g.restore()
    }
    layer.key = { spin: globe.spin, tilt: globe.tilt, radius: view.radius }
}

/**
 * Skulls: pre-rendered once (red glyph with a thin white halo) and stamped with drawImage,
 * which stays fast with thousands on screen.
 */
let skull = null

function skullScale() {
    return Math.min(CONFIG.skullMaxScale, Math.pow(globe.zoom, CONFIG.skullGrowth))
}

function buildSkullSprite(scale = skullScale()) {
    const base = Math.max(view.width < 600 ? 10 : 12, view.fontSize * 1.8)
    const size = Math.round(base * scale)
    const pr = view.pixelRatio
    const c = document.createElement('canvas')
    const cctx = c.getContext('2d')
    cctx.font = `bold ${size}px ${FONT_STACK}`
    const pad = Math.ceil(4 * scale) // room for the halo
    const w = Math.ceil(cctx.measureText(SYMBOL).width) + 2 * pad
    const h = size + 2 * pad
    c.width = Math.ceil(w * pr)
    c.height = Math.ceil(h * pr)
    cctx.scale(pr, pr)
    cctx.font = `bold ${size}px ${FONT_STACK}`
    cctx.textAlign = 'center'
    cctx.textBaseline = 'middle'
    // a thin white halo so the glyph stays readable on dense land, then the crisp red glyph
    cctx.fillStyle = COLORS.death
    cctx.shadowColor = COLORS.deathHalo
    cctx.shadowBlur = 3
    cctx.fillText(SYMBOL, w / 2, h / 2 + 0.5)
    cctx.shadowBlur = 0
    cctx.shadowColor = 'transparent'
    cctx.fillText(SYMBOL, w / 2, h / 2 + 0.5)
    skull = { canvas: c, w, h, scale }
}

// positions computed once per frame, then used for the dots and the skulls
let skPx = new Float32Array(0)
let skPy = new Float32Array(0)
let skAlpha = new Float32Array(0)
let skLift = new Float32Array(0)

function drawSkulls(t, cs, ss, ct, st) {
    const R = view.radius
    const { canvas: img, w, h } = skull
    // the float distance and the origin dot grow with the skulls
    const rise = CONFIG.skullRise * view.cellH * skull.scale
    const dot = Math.max(2, view.fontSize * 0.3 * Math.sqrt(skull.scale))
    const n = nextEvent - firstVisible
    if (skPx.length < n) {
        const size = Math.max(n, skPx.length * 2, 1024)
        skPx = new Float32Array(size)
        skPy = new Float32Array(size)
        skAlpha = new Float32Array(size)
        skLift = new Float32Array(size)
    }

    let m = 0
    for (let i = firstVisible; i < nextEvent; i++) {
        const gx = evX[i], gy = evY[i], gz = evZ[i]
        const x1 = gx * cs + gz * ss
        const z1 = -gx * ss + gz * cs
        const vz = gy * st + z1 * ct
        if (vz < 0) continue // behind the globe
        const vy = gy * ct - z1 * st

        const px = view.cx + x1 * R
        const py = view.cy - vy * R
        if (px < -w || px > view.width + w || py < -h || py > view.height + rise + h) continue

        const age = t - evTime[i]
        const p = age / CONFIG.skullLife
        const limbFade = vz < 0.2 ? vz / 0.2 : 1
        const fadeIn = age < 0.12 ? age / 0.12 : 1
        const fadeOut = p > 0.55 ? 1 - (p - 0.55) / 0.45 : 1
        const alpha = limbFade * fadeIn * fadeOut
        if (alpha <= 0.02) continue

        skPx[m] = px
        skPy[m] = py
        skAlpha[m] = alpha
        skLift[m] = (1 - (1 - p) * (1 - p)) * rise
        m++
    }

    // origin dots first, so the skulls drawn afterwards sit on top
    ctx.fillStyle = COLORS.death
    for (let k = 0; k < m; k++) {
        ctx.globalAlpha = skAlpha[k]
        ctx.fillRect(skPx[k] - dot / 2, skPy[k] - dot / 2, dot, dot)
    }
    for (let k = 0; k < m; k++) {
        ctx.globalAlpha = skAlpha[k]
        ctx.drawImage(img, skPx[k] - w / 2, skPy[k] - skLift[k] - h / 2, w, h)
    }
    ctx.globalAlpha = 1
}

/**
 * Animate
 */
let lastFrame = performance.now()

function tick(now) {
    const dt = Math.min(0.1, (now - lastFrame) / 1000)
    lastFrame = now

    updateFlight(now)
    // auto-rotate only in World view (a chosen continent stays in front);
    // spin slower when zoomed in so the view doesn't race past
    if (region.code === 0 && !flight && pointers.size === 0) globe.spin += (CONFIG.spinSpeed / globe.zoom) * dt
    view.radius = Math.min(view.width, view.height) * (view.width < 600 ? 0.46 : 0.4) * globe.zoom

    const t = running ? Math.max(0, Math.min(CONFIG.duration, (now - startTime) / 1000)) : 0

    if (running) {
        while (nextEvent < evCount && evTime[nextEvent] <= t) nextEvent++
        while (firstVisible < nextEvent && t - evTime[firstVisible] > CONFIG.skullLife) firstVisible++
        if (t >= CONFIG.duration && !hud.status.textContent) {
            const where = region.code === 0 ? '' : ` in ${region.name}`
            hud.status.textContent = `-- one day${where}: ${nextEvent.toLocaleString('en-US')} ${CONFIG.label} --`
        }
        updateHud(t, nextEvent)
    }

    ctx.fillStyle = COLORS.background
    ctx.fillRect(0, 0, view.width, view.height)

    if (terrainClass) {
        const cs = Math.cos(globe.spin), ss = Math.sin(globe.spin)
        const ct = Math.cos(globe.tilt), st = Math.sin(globe.tilt)
        if (globeMoved()) renderGlobeLayer(cs, ss, ct, st)
        ctx.drawImage(layer.canvas, 0, 0, view.width, view.height)
        // re-render the skull when the zoom has changed its size noticeably
        if (Math.abs(skullScale() - skull.scale) > 0.04 * skull.scale) buildSkullSprite()
        if (running) drawSkulls(t, cs, ss, ct, st)
    }

    requestAnimationFrame(tick)
}

resize()

Promise.all([mapReady, dataReady]).then(() => {
    document.body.classList.add('ready')
    running = true
    selectRegion(REGIONS[0])
})

requestAnimationFrame(tick)
