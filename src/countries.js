import { feature } from 'topojson-client'

/**
 * Turn a world-atlas TopoJSON file into an equirectangular raster of country ids.
 * 0 = ocean, 1..N = country index + 1. Pixel (x, y) covers
 * lon = -180 + (x + 0.5) * 360 / width, lat = 90 - (y + 0.5) * 180 / height.
 *
 * Filled with a scanline even-odd rule (no anti-aliasing), so every pixel holds
 * exactly one id and borders between countries stay clean.
 */
export function rasterizeCountries(topology, width, height) {
    const ids = new Uint16Array(width * height)
    const collection = feature(topology, topology.objects.countries)
    const names = []

    collection.features.forEach((f, i) => {
        const id = i + 1
        names.push(f.properties && f.properties.name)
        const g = f.geometry
        if (!g) return
        const polygons = g.type === 'Polygon' ? [g.coordinates] : g.type === 'MultiPolygon' ? g.coordinates : []

        // row -> x crossings for every ring of this country (even-odd fill)
        const crossings = new Map()
        for (const polygon of polygons) {
            for (const rawRing of polygon) {
                // Rings that cross the date line (Russia, Fiji...) jump from +180 to -180.
                // Unwrap them so they stay continuous, then also draw a copy shifted by 360°.
                const ring = []
                let shift = 0
                let minLon = Infinity
                let maxLon = -Infinity
                for (let k = 0; k < rawRing.length; k++) {
                    let lon = rawRing[k][0]
                    if (k > 0) {
                        const prev = rawRing[k - 1][0]
                        if (lon - prev > 180) shift -= 360
                        else if (prev - lon > 180) shift += 360
                    }
                    lon += shift
                    minLon = Math.min(minLon, lon)
                    maxLon = Math.max(maxLon, lon)
                    ring.push([lon, rawRing[k][1]])
                }
                const offsets = [0]
                if (maxLon > 180) offsets.push(-360)
                if (minLon < -180) offsets.push(360)

                const n = ring.length
                for (const offset of offsets) for (let k = 0; k < n; k++) {
                    const a = ring[k]
                    const b = ring[(k + 1) % n]
                    const x0 = ((a[0] + offset + 180) / 360) * width
                    const y0 = ((90 - a[1]) / 180) * height
                    const x1 = ((b[0] + offset + 180) / 360) * width
                    const y1 = ((90 - b[1]) / 180) * height
                    if (y0 === y1) continue
                    const yMin = Math.min(y0, y1)
                    const yMax = Math.max(y0, y1)
                    // rows whose centre (r + 0.5) lies in [yMin, yMax)
                    const rStart = Math.ceil(yMin - 0.5)
                    const rEnd = Math.ceil(yMax - 0.5) - 1
                    for (let r = rStart; r <= rEnd; r++) {
                        const yc = r + 0.5
                        const x = x0 + ((yc - y0) * (x1 - x0)) / (y1 - y0)
                        let list = crossings.get(r)
                        if (!list) crossings.set(r, (list = []))
                        list.push(x)
                    }
                }
            }
        }

        for (const [r, xs] of crossings) {
            if (r < 0 || r >= height) continue
            xs.sort((p, q) => p - q)
            const row = r * width
            for (let j = 0; j + 1 < xs.length; j += 2) {
                const cStart = Math.max(0, Math.ceil(xs[j] - 0.5))
                const cEnd = Math.min(width - 1, Math.ceil(xs[j + 1] - 0.5) - 1)
                for (let c = cStart; c <= cEnd; c++) ids[row + c] = id
            }
        }
    })

    return { ids, names }
}
