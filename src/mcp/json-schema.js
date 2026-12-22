/**
 * 极简 JSON Schema 校验器(零依赖),用于:
 *   - 按工具声明的 `outputSchema` 校验 `structuredContent`(规范 SHOULD);
 *   - 校验 elicitation 表单回填的内容。
 *
 * 覆盖 MCP 工具 schema 里实际会出现的子集:`type`(含数组形式与 integer / null)、
 * `properties` / `required` / `additionalProperties` / `patternProperties`、`items` /
 * `prefixItems` / `minItems` / `maxItems` / `uniqueItems`、`enum` / `const`、数值与长度
 * 边界、`pattern`、`anyOf` / `oneOf` / `allOf` / `not`、本地 `$ref`(`#/$defs/...`、
 * `#/definitions/...`)。`format`、`$schema`、注解类关键字一律忽略(不校验即放行)。
 * 不认识的关键字也放行 —— 宁可漏报,不可误杀合法结果。
 */

const MAX_ERRORS = 5
const MAX_DEPTH = 64

/**
 * @param {unknown} schema
 * @param {unknown} value
 * @returns {{ valid: boolean, errors: Array<{ path: string, message: string }> }}
 */
export function validateJsonSchema(schema, value) {
  const errors = []
  check(schema, value, '$', schema, errors, 0)
  return { valid: errors.length === 0, errors: errors.slice(0, MAX_ERRORS) }
}

/** 把校验错误压成一行给人 / 给模型看。 */
export function formatSchemaErrors(errors) {
  return errors.map((e) => `${e.path}: ${e.message}`).join('; ')
}

function check(schema, value, path, root, errors, depth) {
  if (errors.length >= MAX_ERRORS) return
  if (schema === true || schema === undefined || schema === null) return
  if (schema === false) {
    errors.push({ path, message: 'no value is allowed here' })
    return
  }
  if (typeof schema !== 'object') return
  if (depth > MAX_DEPTH) return

  if (typeof schema.$ref === 'string') {
    const target = resolveRef(root, schema.$ref)
    if (target !== undefined) check(target, value, path, root, errors, depth + 1)
    // 2019-09 起 $ref 旁边的关键字也生效;继续往下走。
  }

  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type]
    if (!types.some((t) => matchesType(t, value))) {
      errors.push({ path, message: `expected ${types.join(' | ')}, got ${typeName(value)}` })
      return
    }
  }

  if (Array.isArray(schema.enum) && !schema.enum.some((v) => deepEqual(v, value))) {
    errors.push({ path, message: `must be one of ${JSON.stringify(schema.enum).slice(0, 120)}` })
  }
  if ('const' in schema && !deepEqual(schema.const, value)) {
    errors.push({ path, message: `must equal ${JSON.stringify(schema.const).slice(0, 80)}` })
  }

  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) errors.push({ path, message: `must be >= ${schema.minimum}` })
    if (typeof schema.maximum === 'number' && value > schema.maximum) errors.push({ path, message: `must be <= ${schema.maximum}` })
    if (typeof schema.exclusiveMinimum === 'number' && value <= schema.exclusiveMinimum) errors.push({ path, message: `must be > ${schema.exclusiveMinimum}` })
    if (typeof schema.exclusiveMaximum === 'number' && value >= schema.exclusiveMaximum) errors.push({ path, message: `must be < ${schema.exclusiveMaximum}` })
    if (typeof schema.multipleOf === 'number' && schema.multipleOf > 0) {
      const q = value / schema.multipleOf
      if (Math.abs(q - Math.round(q)) > 1e-9) errors.push({ path, message: `must be a multiple of ${schema.multipleOf}` })
    }
  }

  if (typeof value === 'string') {
    const len = [...value].length
    if (typeof schema.minLength === 'number' && len < schema.minLength) errors.push({ path, message: `length must be >= ${schema.minLength}` })
    if (typeof schema.maxLength === 'number' && len > schema.maxLength) errors.push({ path, message: `length must be <= ${schema.maxLength}` })
    if (typeof schema.pattern === 'string') {
      const re = safeRegExp(schema.pattern)
      if (re && !re.test(value)) errors.push({ path, message: `must match pattern ${schema.pattern}` })
    }
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) errors.push({ path, message: `must have >= ${schema.minItems} items` })
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) errors.push({ path, message: `must have <= ${schema.maxItems} items` })
    if (schema.uniqueItems === true) {
      for (let i = 0; i < value.length; i++) {
        for (let j = i + 1; j < value.length; j++) {
          if (deepEqual(value[i], value[j])) {
            errors.push({ path, message: 'items must be unique' })
            i = value.length
            break
          }
        }
      }
    }
    const prefix = Array.isArray(schema.prefixItems) ? schema.prefixItems
      : Array.isArray(schema.items) ? schema.items // draft-07 元组写法
        : null
    if (prefix) {
      prefix.forEach((s, i) => { if (i < value.length) check(s, value[i], `${path}[${i}]`, root, errors, depth + 1) })
      const rest = Array.isArray(schema.items) ? schema.additionalItems : schema.items
      if (rest !== undefined && !Array.isArray(rest)) {
        for (let i = prefix.length; i < value.length; i++) check(rest, value[i], `${path}[${i}]`, root, errors, depth + 1)
      }
    } else if (schema.items !== undefined) {
      value.forEach((item, i) => check(schema.items, item, `${path}[${i}]`, root, errors, depth + 1))
    }
  }

  if (isPlainObject(value)) {
    const props = isPlainObject(schema.properties) ? schema.properties : {}
    if (Array.isArray(schema.required)) {
      for (const key of schema.required) {
        if (!Object.prototype.hasOwnProperty.call(value, key)) errors.push({ path, message: `missing required property "${key}"` })
      }
    }
    const patterns = isPlainObject(schema.patternProperties)
      ? Object.entries(schema.patternProperties).map(([p, s]) => [safeRegExp(p), s]).filter(([re]) => re)
      : []
    for (const [key, v] of Object.entries(value)) {
      const childPath = `${path}.${key}`
      let matched = false
      if (Object.prototype.hasOwnProperty.call(props, key)) {
        matched = true
        check(props[key], v, childPath, root, errors, depth + 1)
      }
      for (const [re, s] of patterns) {
        if (re.test(key)) {
          matched = true
          check(s, v, childPath, root, errors, depth + 1)
        }
      }
      if (!matched && schema.additionalProperties !== undefined) {
        if (schema.additionalProperties === false) errors.push({ path: childPath, message: 'additional property not allowed' })
        else check(schema.additionalProperties, v, childPath, root, errors, depth + 1)
      }
    }
    const count = Object.keys(value).length
    if (typeof schema.minProperties === 'number' && count < schema.minProperties) errors.push({ path, message: `must have >= ${schema.minProperties} properties` })
    if (typeof schema.maxProperties === 'number' && count > schema.maxProperties) errors.push({ path, message: `must have <= ${schema.maxProperties} properties` })
  }

  if (Array.isArray(schema.allOf)) {
    for (const s of schema.allOf) check(s, value, path, root, errors, depth + 1)
  }
  if (Array.isArray(schema.anyOf)) {
    if (!schema.anyOf.some((s) => passes(s, value, root, depth))) errors.push({ path, message: 'must match at least one schema in anyOf' })
  }
  if (Array.isArray(schema.oneOf)) {
    const n = schema.oneOf.filter((s) => passes(s, value, root, depth)).length
    if (n !== 1) errors.push({ path, message: `must match exactly one schema in oneOf (matched ${n})` })
  }
  if (schema.not !== undefined && passes(schema.not, value, root, depth)) {
    errors.push({ path, message: 'must not match the "not" schema' })
  }
}

function passes(schema, value, root, depth) {
  const errs = []
  check(schema, value, '$', root, errs, depth + 1)
  return errs.length === 0
}

function resolveRef(root, ref) {
  if (!ref.startsWith('#')) return undefined // 只支持本地引用
  const parts = ref.slice(1).split('/').filter(Boolean).map((p) => p.replace(/~1/g, '/').replace(/~0/g, '~'))
  let node = root
  for (const p of parts) {
    if (node === null || typeof node !== 'object') return undefined
    node = node[decodeURIComponent(p)]
  }
  return node
}

function matchesType(type, value) {
  switch (type) {
    case 'string': return typeof value === 'string'
    case 'number': return typeof value === 'number' && Number.isFinite(value)
    case 'integer': return typeof value === 'number' && Number.isInteger(value)
    case 'boolean': return typeof value === 'boolean'
    case 'null': return value === null
    case 'array': return Array.isArray(value)
    case 'object': return isPlainObject(value)
    default: return true
  }
}

function typeName(value) {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  if (typeof value === 'number' && Number.isInteger(value)) return 'integer'
  return typeof value
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

function deepEqual(a, b) {
  if (a === b) return true
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  if (Array.isArray(a)) return a.length === b.length && a.every((x, i) => deepEqual(x, b[i]))
  const ka = Object.keys(a)
  const kb = Object.keys(b)
  return ka.length === kb.length && ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && deepEqual(a[k], b[k]))
}

const regexCache = new Map()
function safeRegExp(pattern) {
  if (regexCache.has(pattern)) return regexCache.get(pattern)
  let re = null
  try { re = new RegExp(pattern, 'u') } catch {
    try { re = new RegExp(pattern) } catch { re = null }
  }
  if (regexCache.size > 256) regexCache.clear()
  regexCache.set(pattern, re)
  return re
}
