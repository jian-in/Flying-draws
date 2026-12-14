// 验算用的小矩阵运算。

export type Matrix = number[][]

export const identity = (n: number, scale = 1): Matrix => Array.from({ length: n }, (_, i) => Array.from({ length: n }, (_, j) => (i === j ? scale : 0)))
export const map = (m: Matrix, f: (v: number, i: number, j: number) => number): Matrix => m.map((row, i) => row.map((v, j) => f(v, i, j)))
export const transpose = (m: Matrix): Matrix => m[0].map((_, j) => m.map((row) => row[j]))
export const multiply = (a: Matrix, b: Matrix): Matrix => a.map((row) => b[0].map((_, j) => row.reduce((sum, v, k) => sum + v * b[k][j], 0)))

export function determinant(m: Matrix): number {
  const a = m.map((row) => [...row])
  let result = 1
  for (let c = 0; c < a.length; c++) {
    let pivot = c
    for (let r = c + 1; r < a.length; r++) if (Math.abs(a[r][c]) > Math.abs(a[pivot][c])) pivot = r
    if (!a[pivot][c]) return a.flat().every(Number.isFinite) ? 0 : NaN
    if (pivot !== c) {
      ;[a[pivot], a[c]] = [a[c], a[pivot]]
      result = -result
    }
    result *= a[c][c]
    for (let r = c + 1; r < a.length; r++) {
      const factor = a[r][c] / a[c][c]
      for (let k = c; k < a.length; k++) a[r][k] -= factor * a[c][k]
    }
  }
  return result
}

const minor = (m: Matrix, i: number, j: number): Matrix => m.filter((_, r) => r !== i).map((row) => row.filter((_, c) => c !== j))

/** 伴随矩阵 */
export const adjugate = (m: Matrix): Matrix =>
  m.length === 1 ? [[1]] : map(m, (_, i, j) => ((i + j) % 2 ? -1 : 1) * determinant(minor(m, j, i)))

export function power(m: Matrix, n: number): Matrix {
  if (!Number.isSafeInteger(n) || Math.abs(n) > 64) return map(m, () => NaN)
  let base = m
  if (n < 0) {
    const det = determinant(m)
    const size = Math.max(...m.flat().map(Math.abs), 1) ** m.length
    base = Math.abs(det) <= 1e-12 * size ? map(m, () => NaN) : map(adjugate(m), (v) => v / det)
  }
  let result = identity(m.length)
  for (let k = 0; k < Math.abs(n); k++) result = multiply(result, base)
  return result
}

/** 行最简形。初等行变换前后的矩阵，行最简形一定相同 */
export function reduced(m: Matrix): Matrix {
  const a = m.map((row) => [...row])
  const small = 1e-9 * Math.max(1, ...a.flat().map(Math.abs))
  let lead = 0
  for (let c = 0; c < a[0].length && lead < a.length; c++) {
    let pivot = lead
    for (let r = lead + 1; r < a.length; r++) if (Math.abs(a[r][c]) > Math.abs(a[pivot][c])) pivot = r
    if (Math.abs(a[pivot][c]) <= small) {
      for (let r = lead; r < a.length; r++) a[r][c] = 0
      continue
    }
    ;[a[pivot], a[lead]] = [a[lead], a[pivot]]
    const head = a[lead][c]
    a[lead] = a[lead].map((v) => v / head)
    for (let r = 0; r < a.length; r++) {
      if (r === lead) continue
      const factor = a[r][c]
      if (factor) a[r] = a[r].map((v, k) => v - factor * a[lead][k])
    }
    lead++
  }
  return a
}

export const rank = (m: Matrix): number => reduced(m).filter((row) => row.some((v) => Math.abs(v) > 1e-9)).length
