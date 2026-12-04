// A passkey is named after the device and browser that made it, so nobody has to think of a name.
export function deviceName(agent: string) {
  const system = /iPhone/.test(agent)
    ? 'iPhone'
    : /iPad/.test(agent)
      ? 'iPad'
      : /Android/.test(agent)
        ? 'Android'
        : /Macintosh/.test(agent)
          ? 'Mac'
          : /Windows/.test(agent)
            ? 'Windows'
            : /CrOS/.test(agent)
              ? 'Chromebook'
              : /Linux/.test(agent)
                ? 'Linux'
                : 'This device'
  const browser = /Edg(e|A|iOS)?\//.test(agent)
    ? 'Edge'
    : /Firefox\/|FxiOS\//.test(agent)
      ? 'Firefox'
      : /OPR\//.test(agent)
        ? 'Opera'
        : /Chrome\/|CriOS\/|Chromium\//.test(agent)
          ? 'Chrome'
          : /Safari\//.test(agent)
            ? 'Safari'
            : 'browser'
  return system + ', ' + browser
}
