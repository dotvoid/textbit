// Positions of list items: fractional indexes, strings that sort between any
// two others, so an item goes anywhere without moving the rest.
//
// The keys are the well-known base-62 kind: an integer part whose first
// character says how long it is, then a fraction. Appending keeps the key
// short (its length grows with the logarithm of the count), and a key is
// always found between two others. A short random tail makes two people
// inserting at one place at once get two positions, not one.

const DIGITS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'
const ZERO = 'a0'
const SMALLEST = `A${'0'.repeat(26)}`
/** Random digits after a new key: two at one place at once rarely meet */
const TAIL = 3

/** A position between two others; none given at an end is that end */
export function positionBetween(before?: string, after?: string, random: () => number = Math.random): string {
  if (before !== undefined && after !== undefined && before >= after) {
    // Two at one place already, or out of order: after both, as near as can be
    return positionBetween(before > after ? before : after, undefined, random)
  }
  const key = keyBetween(before, after)
  const tail = Array.from({ length: TAIL }, () => DIGITS[1 + Math.floor(random() * (DIGITS.length - 1))]).join('')
  const tailed = key + tail
  return after === undefined || tailed < after ? tailed : key
}

function keyBetween(a: string | undefined, b: string | undefined): string {
  if (a === undefined && b === undefined) {
    return ZERO
  }
  if (a === undefined) {
    const ib = integerPart(b!)
    const fb = b!.slice(ib.length)
    if (ib === SMALLEST) {
      return ib + midpoint('', fb)
    }
    if (ib < b!) {
      return ib
    }
    const smaller = decrement(ib)
    if (smaller === undefined) {
      throw new Error('y-quorum: no position before the first')
    }
    return smaller
  }
  if (b === undefined) {
    const ia = integerPart(a)
    const fa = a.slice(ia.length)
    const larger = increment(ia)
    return larger === undefined ? ia + midpoint(fa, undefined) : larger
  }
  const ia = integerPart(a)
  const fa = a.slice(ia.length)
  const ib = integerPart(b)
  const fb = b.slice(ib.length)
  if (ia === ib) {
    return ia + midpoint(fa, fb)
  }
  const larger = increment(ia)
  if (larger === undefined) {
    throw new Error('y-quorum: no position after the last')
  }
  return larger < b ? larger : ia + midpoint(fa, undefined)
}

// Digits between two fractions, `b` none for the end
function midpoint(a: string, b: string | undefined): string {
  if (b !== undefined) {
    let n = 0
    while ((a[n] ?? '0') === b[n]) {
      n++
    }
    if (n > 0) {
      return b.slice(0, n) + midpoint(a.slice(n), b.slice(n))
    }
  }
  const digitA = a ? DIGITS.indexOf(a[0]) : 0
  const digitB = b !== undefined ? DIGITS.indexOf(b[0]) : DIGITS.length
  if (digitB - digitA > 1) {
    return DIGITS[Math.round((digitA + digitB) / 2)]
  }
  if (b !== undefined && b.length > 1) {
    return b.slice(0, 1)
  }
  return DIGITS[digitA] + midpoint(a.slice(1), undefined)
}

function integerLength(head: string): number {
  if (head >= 'a' && head <= 'z') {
    return head.charCodeAt(0) - 'a'.charCodeAt(0) + 2
  }
  if (head >= 'A' && head <= 'Z') {
    return 'Z'.charCodeAt(0) - head.charCodeAt(0) + 2
  }
  throw new Error(`y-quorum: ${JSON.stringify(head)} does not begin a position`)
}

function integerPart(key: string): string {
  const length = integerLength(key[0])
  if (length > key.length) {
    throw new Error(`y-quorum: ${JSON.stringify(key)} is not a position`)
  }
  return key.slice(0, length)
}

function increment(x: string): string | undefined {
  const head = x[0]
  const digits = x.slice(1).split('')
  for (let i = digits.length - 1; i >= 0; i--) {
    const d = DIGITS.indexOf(digits[i]) + 1
    if (d < DIGITS.length) {
      digits[i] = DIGITS[d]
      return head + digits.join('')
    }
    digits[i] = '0'
  }
  if (head === 'Z') {
    return ZERO
  }
  if (head === 'z') {
    return undefined
  }
  const next = String.fromCharCode(head.charCodeAt(0) + 1)
  if (next > 'a') {
    digits.push('0')
  } else {
    digits.pop()
  }
  return next + digits.join('')
}

function decrement(x: string): string | undefined {
  const head = x[0]
  const digits = x.slice(1).split('')
  for (let i = digits.length - 1; i >= 0; i--) {
    const d = DIGITS.indexOf(digits[i]) - 1
    if (d >= 0) {
      digits[i] = DIGITS[d]
      return head + digits.join('')
    }
    digits[i] = DIGITS[DIGITS.length - 1]
  }
  if (head === 'a') {
    return `Z${DIGITS[DIGITS.length - 1]}`
  }
  if (head === 'A') {
    return undefined
  }
  const previous = String.fromCharCode(head.charCodeAt(0) - 1)
  if (previous < 'Z') {
    digits.push(DIGITS[DIGITS.length - 1])
  } else {
    digits.pop()
  }
  return previous + digits.join('')
}
