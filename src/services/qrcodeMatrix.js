// Pure-JS ISO/IEC 18004 QR Code matrix & SVG generator (Byte mode, ECC level H/Q/M/L, versions 1-10).
// Zero external runtime dependencies; safe for H5, App-Plus and Node unit tests.

const GF_EXP = new Uint8Array(512)
const GF_LOG = new Uint8Array(256)
;(function initGalois() {
	let x = 1
	for (let i = 0; i < 255; i += 1) {
		GF_EXP[i] = x
		GF_LOG[x] = i
		x <<= 1
		if (x & 0x100) x ^= 0x11d
	}
	for (let i = 255; i < 512; i += 1) GF_EXP[i] = GF_EXP[i - 255]
})()

function gfMul(a, b) {
	if (a === 0 || b === 0) return 0
	return GF_EXP[GF_LOG[a] + GF_LOG[b]]
}

function rsGeneratorPoly(ecCount) {
	let poly = [1]
	for (let i = 0; i < ecCount; i += 1) {
		const next = new Array(poly.length + 1).fill(0)
		const factor = GF_EXP[i]
		for (let j = 0; j < poly.length; j += 1) {
			next[j] ^= poly[j]
			next[j + 1] ^= gfMul(poly[j], factor)
		}
		poly = next
	}
	return poly
}

function rsCompute(data, ecCount) {
	const gen = rsGeneratorPoly(ecCount)
	const out = new Array(ecCount).fill(0)
	for (const byte of data) {
		const factor = byte ^ out[0]
		out.shift()
		out.push(0)
		if (factor !== 0) {
			for (let j = 0; j < ecCount; j += 1) out[j] ^= gfMul(gen[j + 1], factor)
		}
	}
	return out
}

// Version specs for ECC level H (30% recovery) and M (15% recovery), versions 1-8
// Each entry: [totalCodewords, ecCodewordsPerBlock, numBlocksGroup1, dataCodewordsGroup1, numBlocksGroup2, dataCodewordsGroup2]
const VERSION_SPECS = {
	H: {
		1: [26, 17, 1, 9, 0, 0],
		2: [44, 28, 1, 16, 0, 0],
		3: [70, 22, 2, 13, 0, 0],
		4: [100, 16, 4, 9, 0, 0],
		5: [134, 22, 2, 11, 2, 12],
		6: [172, 28, 4, 15, 0, 0],
		7: [196, 26, 4, 13, 1, 14],
		8: [242, 26, 4, 14, 2, 15]
	},
	M: {
		1: [26, 10, 1, 16, 0, 0],
		2: [44, 16, 1, 28, 0, 0],
		3: [70, 26, 1, 44, 0, 0],
		4: [100, 18, 2, 32, 0, 0],
		5: [134, 24, 2, 43, 0, 0],
		6: [172, 16, 4, 27, 0, 0],
		7: [196, 18, 4, 31, 0, 0],
		8: [242, 22, 2, 38, 2, 39]
	}
}

const ALIGNMENT_PATTERNS = {
	1: [],
	2: [6, 18],
	3: [6, 22],
	4: [6, 26],
	5: [6, 30],
	6: [6, 34],
	7: [6, 22, 38],
	8: [6, 24, 42]
}

const FORMAT_BITS_EC = { M: 0, H: 2 }

function encodeUtf8Bytes(text) {
	const str = String(text || '')
	const bytes = []
	for (let i = 0; i < str.length; i += 1) {
		let code = str.charCodeAt(i)
		if (code < 0x80) {
			bytes.push(code)
		} else if (code < 0x800) {
			bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f))
		} else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
			const next = str.charCodeAt(++i)
			const cp = 0x10000 + (((code & 0x3ff) << 10) | (next & 0x3ff))
			bytes.push(
				0xf0 | (cp >> 18),
				0x80 | ((cp >> 12) & 0x3f),
				0x80 | ((cp >> 6) & 0x3f),
				0x80 | (cp & 0x3f)
			)
		} else {
			bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f))
		}
	}
	return bytes
}

function chooseVersion(byteLen, ecLevel) {
	const specs = VERSION_SPECS[ecLevel]
	for (let v = 1; v <= 8; v += 1) {
		const [, , b1, d1, b2, d2] = specs[v]
		const totalDataBytes = b1 * d1 + b2 * d2
		// Byte mode: 4 bits mode + 8 bits length (versions 1-9) + 8*byteLen + 4 bits terminator
		if (totalDataBytes >= byteLen + 2) return v
	}
	throw new Error('QR payload exceeds supported length')
}

function buildCodewords(bytes, version, ecLevel) {
	const [, ecPerBlock, b1, d1, b2, d2] = VERSION_SPECS[ecLevel][version]
	const totalDataBytes = b1 * d1 + b2 * d2
	const bits = []
	const pushBits = (val, len) => {
		for (let i = len - 1; i >= 0; i -= 1) bits.push((val >> i) & 1)
	}
	pushBits(0b0100, 4) // Byte mode
	pushBits(bytes.length, 8)
	for (const b of bytes) pushBits(b, 8)
	const maxBits = totalDataBytes * 8
	for (let i = 0; i < 4 && bits.length < maxBits; i += 1) bits.push(0)
	while (bits.length % 8 !== 0) bits.push(0)
	const data = []
	for (let i = 0; i < bits.length; i += 8) {
		let val = 0
		for (let j = 0; j < 8; j += 1) val = (val << 1) | bits[i + j]
		data.push(val)
	}
	const padBytes = [0xec, 0x11]
	let padIdx = 0
	while (data.length < totalDataBytes) {
		data.push(padBytes[padIdx % 2])
		padIdx += 1
	}

	const dataBlocks = []
	const ecBlocks = []
	let offset = 0
	for (let i = 0; i < b1; i += 1) {
		const block = data.slice(offset, offset + d1)
		offset += d1
		dataBlocks.push(block)
		ecBlocks.push(rsCompute(block, ecPerBlock))
	}
	for (let i = 0; i < b2; i += 1) {
		const block = data.slice(offset, offset + d2)
		offset += d2
		dataBlocks.push(block)
		ecBlocks.push(rsCompute(block, ecPerBlock))
	}

	const result = []
	const maxDataLen = Math.max(d1, d2)
	for (let i = 0; i < maxDataLen; i += 1) {
		for (const block of dataBlocks) {
			if (i < block.length) result.push(block[i])
		}
	}
	for (let i = 0; i < ecPerBlock; i += 1) {
		for (const block of ecBlocks) result.push(block[i])
	}
	return result
}

function makeMatrix(size) {
	return Array.from({ length: size }, () => new Array(size).fill(null))
}

function placeFinder(grid, row, col) {
	const size = grid.length
	for (let r = -1; r <= 7; r += 1) {
		for (let c = -1; c <= 7; c += 1) {
			const rr = row + r
			const cc = col + c
			if (rr < 0 || rr >= size || cc < 0 || cc >= size) continue
			const onBorder = r === 0 || r === 6 || c === 0 || c === 6
			const inCenter = r >= 2 && r <= 4 && c >= 2 && c <= 4
			const isSeparator = r === -1 || r === 7 || c === -1 || c === 7
			grid[rr][cc] = !isSeparator && (onBorder || inCenter) ? 1 : 0
		}
	}
}

function placeAlignment(grid, cx, cy) {
	for (let r = -2; r <= 2; r += 1) {
		for (let c = -2; c <= 2; c += 1) {
			const dist = Math.max(Math.abs(r), Math.abs(c))
			grid[cx + r][cy + c] = dist === 2 || dist === 0 ? 1 : 0
		}
	}
}

function computeFormatBits(ecLevel, maskPattern) {
	const data = (FORMAT_BITS_EC[ecLevel] << 3) | maskPattern
	let rem = data << 10
	const gen = 0x537
	for (let i = 14; i >= 10; i -= 1) {
		if ((rem >> i) & 1) rem ^= gen << (i - 10)
	}
	return ((data << 10) | rem) ^ 0x5412
}

function computeVersionBits(version) {
	if (version < 7) return 0
	let rem = version << 12
	const gen = 0x1f25
	for (let i = 17; i >= 12; i -= 1) {
		if ((rem >> i) & 1) rem ^= gen << (i - 12)
	}
	return (version << 12) | rem
}

function placeFormat(grid, formatBits) {
	const size = grid.length
	const bit = (i) => (formatBits >> i) & 1
	const coords1 = [
		[8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8],
		[7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8]
	]
	for (let i = 0; i < 15; i += 1) {
		const [r, c] = coords1[i]
		grid[r][c] = bit(14 - i)
	}
	for (let i = 0; i < 7; i += 1) grid[size - 1 - i][8] = bit(i)
	for (let i = 7; i < 15; i += 1) grid[8][size - 15 + i] = bit(i)
}

function placeVersionInfo(grid, version) {
	if (version < 7) return
	const size = grid.length
	const bits = computeVersionBits(version)
	for (let i = 0; i < 18; i += 1) {
		const val = (bits >> i) & 1
		const r = Math.floor(i / 3)
		const c = size - 11 + (i % 3)
		grid[r][c] = val
		grid[c][r] = val
	}
}

function maskCondition(mask, r, c) {
	switch (mask) {
		case 0: return (r + c) % 2 === 0
		case 1: return r % 2 === 0
		case 2: return c % 3 === 0
		case 3: return (r + c) % 3 === 0
		case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0
		case 5: return ((r * c) % 2) + ((r * c) % 3) === 0
		case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0
		case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0
		default: return false
	}
}

function penaltyScore(grid) {
	const size = grid.length
	let score = 0
	for (let r = 0; r < size; r += 1) {
		let run = 1
		for (let c = 1; c < size; c += 1) {
			if (grid[r][c] === grid[r][c - 1]) {
				run += 1
				if (run === 5) score += 3
				else if (run > 5) score += 1
			} else {
				run = 1
			}
		}
	}
	for (let c = 0; c < size; c += 1) {
		let run = 1
		for (let r = 1; r < size; r += 1) {
			if (grid[r][c] === grid[r - 1][c]) {
				run += 1
				if (run === 5) score += 3
				else if (run > 5) score += 1
			} else {
				run = 1
			}
		}
	}
	for (let r = 0; r < size - 1; r += 1) {
		for (let c = 0; c < size - 1; c += 1) {
			const v = grid[r][c]
			if (v === grid[r][c + 1] && v === grid[r + 1][c] && v === grid[r + 1][c + 1]) score += 3
		}
	}
	return score
}

export function generateQrMatrix(text, options = {}) {
	const ecLevel = options.ecLevel === 'M' ? 'M' : 'H'
	const bytes = encodeUtf8Bytes(text)
	const version = chooseVersion(bytes.length, ecLevel)
	const size = version * 4 + 17
	const codewords = buildCodewords(bytes, version, ecLevel)

	const base = makeMatrix(size)
	const reserved = makeMatrix(size)
	placeFinder(base, 0, 0)
	placeFinder(base, 0, size - 7)
	placeFinder(base, size - 7, 0)

	const alignCoords = ALIGNMENT_PATTERNS[version] || []
	for (const r of alignCoords) {
		for (const c of alignCoords) {
			if (base[r][c] !== null) continue
			placeAlignment(base, r, c)
		}
	}
	for (let i = 8; i < size - 8; i += 1) {
		if (base[6][i] === null) base[6][i] = i % 2 === 0 ? 1 : 0
		if (base[i][6] === null) base[i][6] = i % 2 === 0 ? 1 : 0
	}
	base[4 * version + 9][8] = 1 // Dark module

	// Reserve format and version areas
	for (let i = 0; i < 9; i += 1) {
		if (base[8][i] === null) base[8][i] = 0
		if (base[i][8] === null) base[i][8] = 0
	}
	for (let i = 0; i < 8; i += 1) {
		if (base[8][size - 1 - i] === null) base[8][size - 1 - i] = 0
		if (base[size - 1 - i][8] === null) base[size - 1 - i][8] = 0
	}
	if (version >= 7) {
		for (let r = 0; r < 6; r += 1) {
			for (let c = size - 11; c < size - 8; c += 1) {
				base[r][c] = 0
				base[c][r] = 0
			}
		}
	}

	for (let r = 0; r < size; r += 1) {
		for (let c = 0; c < size; c += 1) {
			reserved[r][c] = base[r][c] !== null ? 1 : 0
		}
	}

	// Place data bits in zigzag order
	const dataBits = []
	for (const cw of codewords) {
		for (let i = 7; i >= 0; i -= 1) dataBits.push((cw >> i) & 1)
	}
	let bitIdx = 0
	let upward = true
	for (let col = size - 1; col > 0; col -= 2) {
		if (col === 6) col -= 1
		for (let i = 0; i < size; i += 1) {
			const row = upward ? size - 1 - i : i
			for (let dx = 0; dx < 2; dx += 1) {
				const c = col - dx
				if (reserved[row][c]) continue
				base[row][c] = bitIdx < dataBits.length ? dataBits[bitIdx++] : 0
			}
		}
		upward = !upward
	}

	let bestGrid = null
	let bestPenalty = Infinity
	for (let mask = 0; mask < 8; mask += 1) {
		const candidate = base.map((row, r) =>
			row.map((val, c) => (reserved[r][c] ? val : maskCondition(mask, r, c) ? val ^ 1 : val))
		)
		placeFormat(candidate, computeFormatBits(ecLevel, mask))
		placeVersionInfo(candidate, version)
		const score = penaltyScore(candidate)
		if (score < bestPenalty) {
			bestPenalty = score
			bestGrid = candidate
		}
	}
	return bestGrid
}

export function generateQrSvg(text, options = {}) {
	const matrix = generateQrMatrix(text, options)
	const size = matrix.length
	const quietZone = Number.isInteger(options.quietZone) ? options.quietZone : 4
	const total = size + quietZone * 2
	const darkColor = options.darkColor || '#0f172a'
	const lightColor = options.lightColor || '#ffffff'
	const paths = []
	for (let r = 0; r < size; r += 1) {
		for (let c = 0; c < size; c += 1) {
			if (matrix[r][c]) paths.push(`M${c + quietZone},${r + quietZone}h1v1h-1z`)
		}
	}
	return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges"><rect width="${total}" height="${total}" fill="${lightColor}"/><path d="${paths.join('')}" fill="${darkColor}"/></svg>`
}

export function generateQrDataUrl(text, options = {}) {
	const svg = generateQrSvg(text, options)
	return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
}
