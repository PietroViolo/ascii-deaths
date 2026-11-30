import Papa from 'papaparse'
import { rasterizeCountries } from './countries.js'

/**
 * Config
 */
const CONFIG = {
    dataUrl: './data/deaths.csv',          // swap for './data/births.csv' to show births
    countriesUrl: './data/countries-50m.json',
    label: 'deaths',
    duration: 60,          // seconds on screen; 1 second = 1 real minute, so 60 s = one hour
    spinSpeed: 0.05,       // globe auto-rotation, radians per second
    startLongitude: 70,    // longitude facing the viewer at start (degrees east)
    startTilt: 0.35,       // radians; positive shows more of the northern hemisphere
    skullLife: 2.8,        // seconds a skull stays visible
    skullRise: 3,          // how many text rows a skull floats upward
    cellsAcross: 100,      // detail: roughly how many character rows fit in the shorter screen side
}

// U+2620 skull and crossbones; U+FE0E asks for the plain text glyph (not a colour emoji) so it can be drawn red
const SYMBOL = '☠︎'

// Visual hierarchy: coastlines darkest, then borders, then land fill, then ocean.
const LAND_RAMP = '.:-=+*#'   // land interior, light -> dark
const OCEAN_RAMP = ' .'       // ocean, lit -> shadow (sparse so land reads clearly)
const COLORS = {
    background: '#ffffff',
    coast: '#000000',
    border: '#5a5a5a',
    land: '#9a9a9a',
    ocean: '#b8c4d2',
    rim: '#d4dae2',
    death: '#e0001b',
}
const FONT_STACK = 'ui-monospace, "SF Mono", Menlo, Consolas, "Liberation Mono", "Courier New", monospace'

/**
 * Canvas
 */
const canvas = document.querySelector('canvas.ascii')
const ctx = canvas.getContext('2d')

const view = {
    width: 0, height: 0, pixelRatio: 1,
    fontSize: 10, cellW: 6, cellH: 10, cols: 0, rows: 0,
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
    view.fontSize = Math.max(6, Math.min(11, Math.round(minSide / CONFIG.cellsAcross)))
    ctx.font = `${view.fontSize}px ${FONT_STACK}`
    view.cellW = ctx.measureText('M').width
    view.cellH = view.fontSize
    view.cols = Math.ceil(view.width / view.cellW)
    view.rows = Math.ceil(view.height / view.cellH)
    view.cx = view.width / 2
    view.cy = view.height / 2 + view.cellH
}
window.addEventListener('resize', resize)
resize()

/**
 * Globe state + interaction
 */
function degToRad(deg) { return (deg * Math.PI) / 180 }

const globe = {
    spin: -degToRad(CONFIG.startLongitude),
    tilt: CONFIG.startTilt,
    zoom: 1,
}

let dragging = false
let lastPointer = null
canvas.addEventListener('pointerdown', (e) => {
    dragging = true
    lastPointer = { x: e.clientX, y: e.clientY }
    canvas.setPointerCapture(e.pointerId)
})
canvas.addEventListener('pointermove', (e) => {
    if (!dragging) return
    const dx = e.clientX - lastPointer.x
    const dy = e.clientY - lastPointer.y
    lastPointer = { x: e.clientX, y: e.clientY }
    const k = 1 / (view.radius || 1)
    globe.spin += dx * k
    globe.tilt = Math.max(-1.3, Math.min(1.3, globe.tilt + dy * k))
})
const endDrag = () => { dragging = false }
canvas.addEventListener('pointerup', endDrag)
canvas.addEventListener('pointercancel', endDrag)
canvas.addEventListener('wheel', (e) => {
    e.preventDefault()
    globe.zoom = Math.max(0.5, Math.min(3, globe.zoom * Math.exp(-e.deltaY * 0.001)))
}, { passive: false })

/**
 * Map data
 * - countries-50m.json (Natural Earth via world-atlas): which country, if any, is at each lat/lon
 * - day.jpg: brightness adds terrain detail to land (deserts lighter, forests darker)
 */
const MAP_W = 2048
const MAP_H = 1024
let countryIds = null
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
    countryIds = rasterizeCountries(topology, MAP_W, MAP_H).ids

    const c = document.createElement('canvas')
    c.width = MAP_W
    c.height = MAP_H
    const cctx = c.getContext('2d', { willReadFrequently: true })
    cctx.drawImage(dayImg, 0, 0, MAP_W, MAP_H)
    const day = cctx.getImageData(0, 0, MAP_W, MAP_H).data
    terrain = new Float32Array(MAP_W * MAP_H)
    for (let i = 0; i < MAP_W * MAP_H; i++) {
        terrain[i] = (0.299 * day[i * 4] + 0.587 * day[i * 4 + 1] + 0.114 * day[i * 4 + 2]) / 255
    }
})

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

function toView(gx, gy, gz, cs, ss, ct, st, out) {
    const x1 = gx * cs + gz * ss
    const z1 = -gx * ss + gz * cs
    out[0] = x1
    out[1] = gy * ct - z1 * st
    out[2] = gy * st + z1 * ct
    return out
}

/**
 * Deaths data
 */
const events = []
const active = []
let nextEvent = 0
let count = 0

const dataReady = new Promise((resolve) => {
    Papa.parse(CONFIG.dataUrl, {
        download: true,
        header: true,
        skipEmptyLines: true,
        dynamicTyping: true,
        complete: (results) => {
            // The R pipeline's final join duplicates some rows (same place, same timestamp);
            // drop exact duplicates so each event is counted once.
            const seen = new Set()
            for (const row of results.data) {
                const lon = parseFloat(row.longitude)
                const lat = parseFloat(row.latitude)
                const time = parseFloat(row.time)
                if (!(lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180 && time >= 0)) continue
                const key = `${lon}|${lat}|${time}`
                if (seen.has(key)) continue
                seen.add(key)
                const la = degToRad(lat)
                const lo = degToRad(lon)
                events.push({
                    time,
                    x: Math.cos(la) * Math.sin(lo),
                    y: Math.sin(la),
                    z: Math.cos(la) * Math.cos(lo),
                })
            }
            events.sort((a, b) => a.time - b.time)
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
    restart: document.querySelector('[data-hud="restart"]'),
}
const BAR_WIDTH = 24

function updateHud(t) {
    const minutes = Math.floor(t)
    const seconds = Math.floor((t - minutes) * 60)
    hud.elapsed.textContent = `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')} / 60:00`
    hud.count.textContent = count.toLocaleString('en-US')
    const filled = Math.round((t / CONFIG.duration) * BAR_WIDTH)
    hud.bar.textContent = '[' + '#'.repeat(filled) + '.'.repeat(BAR_WIDTH - filled) + ']'
}

/**
 * Timeline
 */
let startTime = performance.now()
let running = false

function restart() {
    startTime = performance.now()
    nextEvent = 0
    count = 0
    active.length = 0
    hud.status.textContent = ''
}
hud.restart.addEventListener('click', restart)

/**
 * Globe rendering
 *
 * Pass 1 samples each character cell: which country (or ocean) is under it, plus lighting.
 * Pass 2 picks a character: cells where the country changes become line characters
 * (- | / \) oriented along the coastline or border; everything else gets a shading ramp.
 */
const OUTSIDE = -1
let cellId = new Int32Array(0)
let cellDark = new Float32Array(0)

function edgeChar(gx, gy) {
    // gx, gy: gradient in pixels (y down). The line runs perpendicular to it.
    let a = (Math.atan2(gy, gx) * 180) / Math.PI + 90
    a = ((a % 180) + 180) % 180
    if (a < 22.5 || a >= 157.5) return '-'
    if (a < 67.5) return '\\'
    if (a < 112.5) return '|'
    return '/'
}

function drawGlobe(cs, ss, ct, st) {
    const { cellW, cellH, cx, cy } = view
    const R = view.radius
    const margin = 1.06

    const c0 = Math.max(0, Math.floor((cx - R * margin) / cellW))
    const c1 = Math.min(view.cols - 1, Math.ceil((cx + R * margin) / cellW))
    const r0 = Math.max(0, Math.floor((cy - R * margin) / cellH))
    const r1 = Math.min(view.rows - 1, Math.ceil((cy + R * margin) / cellH))
    const w = c1 - c0 + 1
    const h = r1 - r0 + 1
    if (w <= 0 || h <= 0) return
    if (cellId.length < w * h) {
        cellId = new Int32Array(w * h)
        cellDark = new Float32Array(w * h)
    }

    // Pass 1: sample the map under every cell
    for (let r = 0; r < h; r++) {
        const ny = -((r + r0 + 0.5) * cellH - cy) / R
        for (let c = 0; c < w; c++) {
            const i = r * w + c
            const nx = ((c + c0 + 0.5) * cellW - cx) / R
            const d2 = nx * nx + ny * ny
            if (d2 > 1) {
                cellId[i] = OUTSIDE
                cellDark[i] = d2
                continue
            }
            const nz = Math.sqrt(1 - d2)

            // view -> globe (inverse tilt, then inverse spin)
            const gy = ny * ct + nz * st
            const z1 = -ny * st + nz * ct
            const gx = nx * cs - z1 * ss
            const gz = nx * ss + z1 * cs

            const lat = Math.asin(Math.max(-1, Math.min(1, gy)))
            const lon = Math.atan2(gx, gz)
            const idx = mapIndex(lat, lon)

            const lum = Math.max(0, nx * light[0] + ny * light[1] + nz * light[2])
            const shadow = 1 - (0.35 + 0.65 * lum)
            const id = countryIds[idx]
            cellId[i] = id
            cellDark[i] = id ? 0.6 * shadow + 0.4 * (1 - terrain[idx]) : shadow
        }
    }

    // Pass 2: choose characters, one string per colour per row
    ctx.textBaseline = 'top'
    ctx.font = `${view.fontSize}px ${FONT_STACK}`
    const rimOuter = 1.045 * 1.045
    const at = (r, c) => (r < 0 || r >= h || c < 0 || c >= w ? OUTSIDE : cellId[r * w + c])

    for (let r = 0; r < h; r++) {
        let coast = '', border = '', land = '', ocean = '', rim = ''
        for (let c = 0; c < w; c++) {
            const i = r * w + c
            const id = cellId[i]

            if (id === OUTSIDE) {
                rim += cellDark[i] < rimOuter && ((r + c) & 1) === 0 ? '.' : ' '
                coast += ' '; border += ' '; land += ' '; ocean += ' '
                continue
            }
            rim += ' '

            if (id === 0) {
                const k = Math.min(OCEAN_RAMP.length - 1, Math.floor(cellDark[i] * OCEAN_RAMP.length * 1.6))
                // checkerboard keeps the ocean light and airy
                ocean += ((r + c) & 1) === 0 || k > 0 ? OCEAN_RAMP[Math.max(k, 1)] : ' '
                coast += ' '; border += ' '; land += ' '
                continue
            }
            ocean += ' '

            // Neighbourhood: is each neighbour the same country? (outside the disc counts as same)
            let touchesOcean = false
            let touchesLowerId = false
            const same = (rr, cc) => {
                const n = at(rr, cc)
                if (n === OUTSIDE || n === id) return 1
                if (n === 0) touchesOcean = true
                else if (n < id) touchesLowerId = true
                return 0
            }
            const tl = same(r - 1, c - 1), t = same(r - 1, c), tr = same(r - 1, c + 1)
            const l = same(r, c - 1), rr = same(r, c + 1)
            const bl = same(r + 1, c - 1), b = same(r + 1, c), br = same(r + 1, c + 1)

            const isEdge = touchesOcean || touchesLowerId
            if (!isEdge) {
                const k = Math.min(LAND_RAMP.length - 1, Math.floor(cellDark[i] * LAND_RAMP.length * 1.3))
                land += LAND_RAMP[k]
                coast += ' '; border += ' '
                continue
            }

            // Sobel gradient of "same country" -> points into this country, across the edge
            const sx = (tr + 2 * rr + br) - (tl + 2 * l + bl)
            const sy = (bl + 2 * b + br) - (tl + 2 * t + tr)
            const ch = sx === 0 && sy === 0 ? 'o' : edgeChar(sx / cellW, sy / cellH)

            if (touchesOcean) {
                coast += ch; border += ' '
            } else {
                border += ch; coast += ' '
            }
            land += ' '
        }

        const x = c0 * cellW
        const y = (r + r0) * cellH
        ctx.fillStyle = COLORS.rim
        ctx.fillText(rim, x, y)
        ctx.fillStyle = COLORS.ocean
        ctx.fillText(ocean, x, y)
        ctx.fillStyle = COLORS.land
        ctx.fillText(land, x, y)
        ctx.fillStyle = COLORS.border
        ctx.fillText(border, x, y)
        ctx.fillStyle = COLORS.coast
        ctx.fillText(coast, x, y)
    }
}

const tmp = [0, 0, 0]

function drawSkulls(t, cs, ss, ct, st) {
    const R = view.radius
    const size = Math.round(Math.max(view.width < 600 ? 10 : 14, view.fontSize * 2.1))
    const dotFont = `bold ${view.fontSize + 2}px ${FONT_STACK}`
    const skullFont = `${size}px ${FONT_STACK}`
    ctx.textBaseline = 'middle'
    ctx.textAlign = 'center'
    ctx.font = skullFont
    const boxW = ctx.measureText(SYMBOL).width + 2
    const boxH = size

    for (const a of active) {
        const age = t - a.born
        const p = age / CONFIG.skullLife
        const v = toView(a.x, a.y, a.z, cs, ss, ct, st, tmp)
        if (v[2] < 0) continue // behind the globe

        const limbFade = Math.min(1, v[2] / 0.25)
        const fadeIn = Math.min(1, age / 0.15)
        const fadeOut = p > 0.6 ? 1 - (p - 0.6) / 0.4 : 1
        const alpha = limbFade * fadeIn * fadeOut
        if (alpha <= 0.01) continue

        const px = view.cx + v[0] * R
        const py = view.cy - v[1] * R
        const rise = (1 - Math.pow(1 - p, 2)) * CONFIG.skullRise * view.cellH

        // a red mark stays at the exact spot while the skull drifts up
        if (age < CONFIG.skullLife * 0.75) {
            ctx.globalAlpha = alpha
            ctx.font = dotFont
            ctx.fillStyle = COLORS.death
            ctx.fillText('*', px, py)
            ctx.font = skullFont
        }

        // knock out the globe characters behind the skull so it reads cleanly
        ctx.globalAlpha = alpha
        ctx.fillStyle = COLORS.background
        ctx.fillRect(px - boxW / 2, py - rise - boxH / 2, boxW, boxH)
        ctx.fillStyle = COLORS.death
        ctx.fillText(SYMBOL, px, py - rise)
    }
    ctx.globalAlpha = 1
    ctx.textAlign = 'left'
}

/**
 * Animate
 */
let lastFrame = performance.now()

function tick(now) {
    const dt = Math.min(0.1, (now - lastFrame) / 1000)
    lastFrame = now

    if (!dragging) globe.spin += CONFIG.spinSpeed * dt
    view.radius = Math.min(view.width, view.height) * (view.width < 600 ? 0.46 : 0.4) * globe.zoom

    const t = running ? Math.min(CONFIG.duration, (now - startTime) / 1000) : 0

    if (running) {
        while (nextEvent < events.length && events[nextEvent].time <= t) {
            active.push({ ...events[nextEvent++], born: t })
            count++
        }
        for (let i = active.length - 1; i >= 0; i--) {
            if (t - active[i].born > CONFIG.skullLife) active.splice(i, 1)
        }
        if (t >= CONFIG.duration && !hud.status.textContent) {
            hud.status.textContent = `-- one hour: ${count.toLocaleString('en-US')} ${CONFIG.label} --`
        }
        updateHud(t)
    }

    ctx.fillStyle = COLORS.background
    ctx.fillRect(0, 0, view.width, view.height)

    if (countryIds) {
        const cs = Math.cos(globe.spin), ss = Math.sin(globe.spin)
        const ct = Math.cos(globe.tilt), st = Math.sin(globe.tilt)
        drawGlobe(cs, ss, ct, st)
        drawSkulls(t, cs, ss, ct, st)
    }

    requestAnimationFrame(tick)
}

Promise.all([mapReady, dataReady]).then(() => {
    document.body.classList.add('ready')
    running = true
    restart()
})

requestAnimationFrame(tick)
