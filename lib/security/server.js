import { validateHeaderName, validateHeaderValue } from "node:http"
import { BlockList, isIP } from "node:net"

const loopback = new BlockList()
loopback.addSubnet("127.0.0.0", 8)
loopback.addAddress("::1", "ipv6")

const proxyHeaders =
  /^(?:forwarded|x-forwarded(?:-.*)?|x-real-ip|via|cf-connecting-ip|true-client-ip|x-client-ip|proxy-connection)$/i

function isLoopback(address) {
  if (typeof address !== "string" || address.includes("%")) return false
  const version = isIP(address)
  return Boolean(version && loopback.check(address, version === 4 ? "ipv4" : "ipv6"))
}

function headerValue(req, name) {
  const values = req.headersDistinct?.[name]
  if (values) return values.length === 1 ? values[0] : null
  return req.headers[name]
}

export function isDirectLocal(req) {
  if (!isLoopback(req.socket?.remoteAddress)) return false
  if (Object.keys(req.headers).some(header => proxyHeaders.test(header))) return false

  const host = headerValue(req, "host")
  if (typeof host !== "string") return false
  const match = /^(localhost\.?|[\d.]+|\[[\da-f:.]+\])(?::\d{1,5})?$/i.exec(host)
  if (!match) return false
  const name = match[1].replace(/^\[|\]$/g, "")
  if (!/^localhost\.?$/i.test(name) && !isLoopback(name)) return false

  const site = headerValue(req, "sec-fetch-site")
  if (site !== undefined && site !== "same-origin" && site !== "none") return false
  const origin = headerValue(req, "origin")
  try {
    const ownOrigin = new URL(`${req.socket.encrypted ? "https" : "http"}://${host}`).origin
    return origin === undefined || origin === ownOrigin
  } catch {
    return false
  }
}

export function serverAuthEntries(auth) {
  if (auth == null) return []
  if (typeof auth !== "object" || Array.isArray(auth)) return null

  const entries = Object.entries(auth)
  for (const [name, value] of entries) {
    if (typeof value !== "string" || !value.trim()) return null
    try {
      validateHeaderName(name)
      validateHeaderValue(name, value)
    } catch {
      return null
    }
  }
  return entries
}
