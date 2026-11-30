import Papa from 'papaparse'

/**
 * Config
 */
const CONFIG = {
    dataUrl: './data/deaths.csv', // swap for './data/births.csv' to show births
    label: 'deaths',
    duration: 60,          // seconds on screen; 1 second = 1 real minute, so 60 s = one hour
    spinSpeed: 0.06,       // globe auto-rotation, radians per second
    startLongitude: 70,    // longitude facing the viewer at start (degrees east)
    startTilt: 0.35,       // radians; positive shows more of the northern hemisphere
    letterLife: 2.8,       // seconds a skull stays visible
    letterRise: 2.2,       // how many text rows a skull floats upward
}

// U+2620 skull and crossbones; U+FE0E asks for the plain text glyph (not a colour emoji) so it can be drawn red
const SYMBOL = '\u2620\uFE0E'
const LAND_RAMP = '=*#%@'      // light -> dark
const OCEAN_RAMP = '..::'      // light -> dark
const COLORS = {
    background: '#ffffff',
    land: '#151515',
    ocean: '#9fb0c4',
    rim: '#c9d0d9',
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
    fontSize: 12, cellW: 7, cellH: 12, cols: 0, rows: 0,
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
    view.fontSize = Math.max(8, Math.min(14, Math.round(minSide / 72)))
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
const globe = {
    spin: -degToRad(CONFIG.startLongitude),
    tilt: CONFIG.startTilt,
    zoom: 1,
}

function degToRad(deg) { return (deg * Math.PI) / 180 }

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
    globe.zoom = Math.max(0.5, Math.min(2.5, globe.zoom * Math.exp(-e.deltaY * 0.001)))
}, { passive: false })

/**
 * Textures -> lookup tables
 * specularClouds.jpg: red channel is high over water (used as land/ocean mask)
 * day.jpg: brightness adds terrain detail (deserts lighter, forests darker)
 */
const TEX_W = 1024
const TEX_H = 512
let waterMask = null
let terrain = null

function loadImage(src) {
    return new Promise((resolve, reject) => {
        const img = new Image()
        img.onload = () => resolve(img)
        img.onerror = reject
        img.src = src
    })
}

function imagePixels(img) {
    const c = document.createElement('canvas')
    c.width = TEX_W
    c.height = TEX_H
    const cctx = c.getContext('2d', { willReadFrequently: true })
    cctx.drawImage(img, 0, 0, TEX_W, TEX_H)
    return cctx.getImageData(0, 0, TEX_W, TEX_H).data
}

const texturesReady = Promise.all([
    loadImage('./earth/specularClouds.jpg'),
    loadImage('./earth/day.jpg'),
]).then(([specImg, dayImg]) => {
    const spec = imagePixels(specImg)
    const day = imagePixels(dayImg)
    waterMask = new Uint8Array(TEX_W * TEX_H)
    terrain = new Float32Array(TEX_W * TEX_H)
    for (let i = 0; i < TEX_W * TEX_H; i++) {
        waterMask[i] = spec[i * 4] > 100 ? 1 : 0
        const r = day[i * 4], g = day[i * 4 + 1], b = day[i * 4 + 2]
        terrain[i] = (0.299 * r + 0.587 * g + 0.114 * b) / 255
    }
})

function texIndex(lat, lon) {
    let u = (lon + Math.PI) / (2 * Math.PI)
    let v = (Math.PI / 2 - lat) / Math.PI
    let x = Math.floor(u * TEX_W) % TEX_W
    let y = Math.min(TEX_H - 1, Math.max(0, Math.floor(v * TEX_H)))
    if (x < 0) x += TEX_W
    return y * TEX_W + x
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
 * Render
 */
const tmp = [0, 0, 0]

function drawGlobe(cs, ss, ct, st) {
    const { cols, rows, cellW, cellH, cx, cy } = view
    const R = view.radius
    const rimOuter = 1.05 * 1.05

    ctx.textBaseline = 'top'
    ctx.font = `${view.fontSize}px ${FONT_STACK}`

    const firstRow = Math.max(0, Math.floor((cy - R * 1.06) / cellH))
    const lastRow = Math.min(rows - 1, Math.ceil((cy + R * 1.06) / cellH))
    const firstCol = Math.max(0, Math.floor((cx - R * 1.06) / cellW))
    const lastCol = Math.min(cols - 1, Math.ceil((cx + R * 1.06) / cellW))

    for (let r = firstRow; r <= lastRow; r++) {
        let land = ''
        let ocean = ''
        let rim = ''
        const ny = -((r + 0.5) * cellH - cy) / R
        for (let c = firstCol; c <= lastCol; c++) {
            const nx = ((c + 0.5) * cellW - cx) / R
            const d2 = nx * nx + ny * ny
            if (d2 > 1) {
                land += ' '
                ocean += ' '
                rim += d2 < rimOuter && ((r + c) & 1) === 0 ? '.' : ' '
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
            const idx = texIndex(lat, lon)

            const lum = Math.max(0, nx * light[0] + ny * light[1] + nz * light[2])
            const shade = 0.3 + 0.7 * lum // 0.3 (shadow) .. 1 (lit)

            if (waterMask[idx]) {
                const dark = 1 - shade
                const i = Math.min(OCEAN_RAMP.length - 1, Math.floor(dark * OCEAN_RAMP.length * 1.2))
                ocean += OCEAN_RAMP[i]
                land += ' '
            } else {
                const dark = 0.7 * (1 - shade) + 0.3 * (1 - terrain[idx])
                const i = Math.min(LAND_RAMP.length - 1, Math.floor(dark * LAND_RAMP.length * 1.25))
                land += LAND_RAMP[i]
                ocean += ' '
            }
            rim += ' '
        }
        const x = firstCol * cellW
        const y = r * cellH
        ctx.fillStyle = COLORS.rim
        ctx.fillText(rim, x, y)
        ctx.fillStyle = COLORS.ocean
        ctx.fillText(ocean, x, y)
        ctx.fillStyle = COLORS.land
        ctx.fillText(land, x, y)
    }
}

function drawLetters(t, cs, ss, ct, st) {
    const R = view.radius
    const size = Math.round(view.fontSize * 1.9)
    ctx.font = `bold ${size}px ${FONT_STACK}`
    ctx.textBaseline = 'middle'
    ctx.textAlign = 'center'
    const boxW = ctx.measureText(SYMBOL).width + 2
    const boxH = size

    for (const a of active) {
        const age = t - a.born
        const p = age / CONFIG.letterLife
        const v = toView(a.x, a.y, a.z, cs, ss, ct, st, tmp)
        if (v[2] < 0) continue // behind the globe

        const limbFade = Math.min(1, v[2] / 0.25)
        const fadeIn = Math.min(1, age / 0.15)
        const fadeOut = p > 0.6 ? 1 - (p - 0.6) / 0.4 : 1
        const alpha = limbFade * fadeIn * fadeOut
        if (alpha <= 0.01) continue

        const rise = (1 - Math.pow(1 - p, 2)) * CONFIG.letterRise * view.cellH
        const sx = view.cx + v[0] * R
        const sy = view.cy - v[1] * R - rise

        ctx.globalAlpha = alpha
        // knock out the globe characters behind the skull so it reads cleanly
        ctx.fillStyle = COLORS.background
        ctx.fillRect(sx - boxW / 2, sy - boxH / 2, boxW, boxH)
        ctx.fillStyle = COLORS.death
        ctx.fillText(SYMBOL, sx, sy)

        // a small red mark stays at the exact spot while the skull drifts up
        if (age < CONFIG.letterLife * 0.7) {
            ctx.globalAlpha = alpha * 0.8
            ctx.font = `${view.fontSize}px ${FONT_STACK}`
            ctx.fillText('.', view.cx + v[0] * R, view.cy - v[1] * R)
            ctx.font = `bold ${size}px ${FONT_STACK}`
        }
    }
    ctx.globalAlpha = 1
    ctx.textAlign = 'left'
}

let lastFrame = performance.now()

function tick(now) {
    const dt = Math.min(0.1, (now - lastFrame) / 1000)
    lastFrame = now

    if (!dragging) globe.spin += CONFIG.spinSpeed * dt
    view.radius = Math.min(view.width, view.height) * 0.4 * globe.zoom

    const t = running ? Math.min(CONFIG.duration, (now - startTime) / 1000) : 0

    if (running) {
        while (nextEvent < events.length && events[nextEvent].time <= t) {
            const e = events[nextEvent++]
            active.push({ ...e, born: t })
            count++
        }
        for (let i = active.length - 1; i >= 0; i--) {
            if (t - active[i].born > CONFIG.letterLife) active.splice(i, 1)
        }
        if (t >= CONFIG.duration && !hud.status.textContent) {
            hud.status.textContent = `-- one hour: ${count.toLocaleString('en-US')} ${CONFIG.label} --`
        }
        updateHud(t)
    }

    ctx.fillStyle = COLORS.background
    ctx.fillRect(0, 0, view.width, view.height)

    if (waterMask) {
        const cs = Math.cos(globe.spin), ss = Math.sin(globe.spin)
        const ct = Math.cos(globe.tilt), st = Math.sin(globe.tilt)
        drawGlobe(cs, ss, ct, st)
        drawLetters(t, cs, ss, ct, st)
    }

    requestAnimationFrame(tick)
}

Promise.all([texturesReady, dataReady]).then(() => {
    document.body.classList.add('ready')
    running = true
    restart()
})

requestAnimationFrame(tick)
