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
    cellsAcross: 125,      // detail: roughly how many character rows fit in the shorter screen side
    maxZoom: 12,
}

// U+2620 skull and crossbones; U+FE0E asks for the plain text glyph (not a colour emoji) so it can be drawn red
const SYMBOL = '☠︎'

const LAND_RAMP = '=*#%@'     // light -> dark
const OCEAN_RAMP = '..::'     // light -> dark
const COLORS = {
    background: '#ffffff',
    land: '#151515',
    ocean: '#9fb0c4',
    rim: '#c9d0d9',
    death: '#e0001b',
}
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
 * - countries-50m.json (Natural Earth via world-atlas) -> land / ocean mask
 * - day.jpg brightness -> terrain detail on land (deserts lighter, forests darker)
 */
const MAP_W = 4096
const MAP_H = 2048
let landMask = null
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
    landMask = new Uint8Array(MAP_W * MAP_H)
    for (let i = 0; i < ids.length; i++) landMask[i] = ids[i] ? 1 : 0

    const c = document.createElement('canvas')
    c.width = MAP_W
    c.height = MAP_H
    const cctx = c.getContext('2d', { willReadFrequently: true })
    cctx.drawImage(dayImg, 0, 0, MAP_W, MAP_H)
    const day = cctx.getImageData(0, 0, MAP_W, MAP_H).data
    terrain = new Uint8Array(MAP_W * MAP_H)
    for (let i = 0; i < MAP_W * MAP_H; i++) {
        terrain[i] = 0.299 * day[i * 4] + 0.587 * day[i * 4 + 1] + 0.114 * day[i * 4 + 2]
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
 * Globe rendering: one character per cell, dark dense characters for land,
 * light dots for ocean, shaded by a light from the upper left.
 */
function drawGlobe(cs, ss, ct, st) {
    const { cellW, cellH, cx, cy } = view
    const R = view.radius
    const margin = 1.06

    const c0 = Math.max(0, Math.floor((cx - R * margin) / cellW))
    const c1 = Math.min(view.cols - 1, Math.ceil((cx + R * margin) / cellW))
    const r0 = Math.max(0, Math.floor((cy - R * margin) / cellH))
    const r1 = Math.min(view.rows - 1, Math.ceil((cy + R * margin) / cellH))
    if (c1 < c0 || r1 < r0) return

    ctx.textBaseline = 'top'
    ctx.font = `${view.fontSize}px ${FONT_STACK}`
    const rimOuter = 1.045 * 1.045
    const x = c0 * cellW

    for (let r = r0; r <= r1; r++) {
        let land = ''
        let ocean = ''
        let rim = ''
        const ny = -((r + 0.5) * cellH - cy) / R
        for (let c = c0; c <= c1; c++) {
            const nx = ((c + 0.5) * cellW - cx) / R
            const d2 = nx * nx + ny * ny
            if (d2 > 1) {
                land += ' '
                ocean += ' '
                rim += d2 < rimOuter && ((r + c) & 1) === 0 ? '.' : ' '
                continue
            }
            rim += ' '
            const nz = Math.sqrt(1 - d2)

            // view -> globe (inverse tilt, then inverse spin)
            const gy = ny * ct + nz * st
            const z1 = -ny * st + nz * ct
            const gx = nx * cs - z1 * ss
            const gz = nx * ss + z1 * cs

            const lat = Math.asin(gy > 1 ? 1 : gy < -1 ? -1 : gy)
            const lon = Math.atan2(gx, gz)
            const idx = mapIndex(lat, lon)

            const lum = Math.max(0, nx * light[0] + ny * light[1] + nz * light[2])
            const shade = 0.3 + 0.7 * lum // 0.3 (shadow) .. 1 (lit)

            if (landMask[idx]) {
                const dark = 0.7 * (1 - shade) + 0.3 * (1 - terrain[idx] / 255)
                land += LAND_RAMP[Math.min(LAND_RAMP.length - 1, Math.floor(dark * LAND_RAMP.length * 1.25))]
                ocean += ' '
            } else {
                const dark = 1 - shade
                ocean += OCEAN_RAMP[Math.min(OCEAN_RAMP.length - 1, Math.floor(dark * OCEAN_RAMP.length * 1.2))]
                land += ' '
            }
        }
        const y = r * cellH
        ctx.fillStyle = COLORS.rim
        ctx.fillText(rim, x, y)
        ctx.fillStyle = COLORS.ocean
        ctx.fillText(ocean, x, y)
        ctx.fillStyle = COLORS.land
        ctx.fillText(land, x, y)
    }
}

/**
 * Skulls: pre-rendered once (white backing + red glyph) and stamped with drawImage,
 * which stays fast with thousands on screen.
 */
let skull = null

function buildSkullSprite() {
    const size = Math.round(Math.max(view.width < 600 ? 9 : 11, view.fontSize * 1.7))
    const pr = view.pixelRatio
    const c = document.createElement('canvas')
    const cctx = c.getContext('2d')
    cctx.font = `${size}px ${FONT_STACK}`
    const w = Math.ceil(cctx.measureText(SYMBOL).width) + 2
    const h = size + 2
    c.width = Math.ceil(w * pr)
    c.height = Math.ceil(h * pr)
    cctx.scale(pr, pr)
    cctx.fillStyle = 'rgba(255, 255, 255, 0.9)'
    cctx.fillRect(0, 0, w, h)
    cctx.font = `${size}px ${FONT_STACK}`
    cctx.textAlign = 'center'
    cctx.textBaseline = 'middle'
    cctx.fillStyle = COLORS.death
    cctx.fillText(SYMBOL, w / 2, h / 2 + 0.5)
    skull = { canvas: c, w, h }
}

function drawSkulls(t, cs, ss, ct, st) {
    const R = view.radius
    const { canvas: img, w, h } = skull
    const rise = CONFIG.skullRise * view.cellH
    const dot = Math.max(2, view.fontSize * 0.3)

    // origin dots first, so skulls drawn afterwards sit on top
    for (let pass = 0; pass < 2; pass++) {
        if (pass === 0) ctx.fillStyle = COLORS.death
        for (let i = firstVisible; i < nextEvent; i++) {
            const gx = evX[i], gy = evY[i], gz = evZ[i]
            const x1 = gx * cs + gz * ss
            const z1 = -gx * ss + gz * cs
            const vy = gy * ct - z1 * st
            const vz = gy * st + z1 * ct
            if (vz < 0) continue // behind the globe

            const px = view.cx + x1 * R
            const py = view.cy - vy * R
            if (px < -w || px > view.width + w || py < -h || py > view.height + rise + h) continue

            const age = t - evTime[i]
            const p = age / CONFIG.skullLife
            const limbFade = Math.min(1, vz / 0.2)
            const fadeIn = Math.min(1, age / 0.12)
            const fadeOut = p > 0.55 ? 1 - (p - 0.55) / 0.45 : 1
            const alpha = limbFade * fadeIn * fadeOut
            if (alpha <= 0.02) continue
            ctx.globalAlpha = alpha

            if (pass === 0) {
                ctx.fillRect(px - dot / 2, py - dot / 2, dot, dot)
            } else {
                const lift = (1 - (1 - p) * (1 - p)) * rise
                ctx.drawImage(img, px - w / 2, py - lift - h / 2, w, h)
            }
        }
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

    if (landMask) {
        const cs = Math.cos(globe.spin), ss = Math.sin(globe.spin)
        const ct = Math.cos(globe.tilt), st = Math.sin(globe.tilt)
        drawGlobe(cs, ss, ct, st)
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
