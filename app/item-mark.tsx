// A visual bookmark derived solely from the public record ID.
export function ItemMark({ id }: { id: string }) {
  let hash = 0
  for (const char of id) hash = (Math.imul(hash, 31) + char.charCodeAt(0)) >>> 0
  return (
    <span
      aria-hidden="true"
      className={'recordMark tone' + (hash % 4)}
      data-shape={(hash >>> 3) % 3}
    >
      {[0, 1, 2, 3].map((n) => (
        <i
          key={n}
          style={{ transform: 'rotate(' + ((hash % 60) + n * (18 + ((hash >>> 8) % 14))) + 'deg)' }}
        />
      ))}
      <b />
    </span>
  )
}
