// The console's address, when an agent on another computer can use it too: HTTPS and not this computer itself. A
// console opened on a loopback address, directly or through a forwarded port, says nothing about where agents reach it.
export function agentAddress(origin: string) {
  const { protocol, hostname } = new URL(origin)
  const loopback = hostname === 'localhost' || hostname.endsWith('.localhost') || hostname === '[::1]' || /^127\./.test(hostname)
  return protocol === 'https:' && !loopback ? origin : null
}
