// A short list of exclusive options shown as cards, in place of a browser <select>. Each card is a real radio input
// inside its label, so a form reads it by `name` as it read the select, and a keyboard and a screen reader still work.
export function Choice({
  name,
  legend,
  defaultValue,
  options,
}: {
  name: string
  legend: string
  defaultValue: string
  options: { value: string; label: string; hint?: string }[]
}) {
  return (
    <fieldset className="choice">
      <legend>{legend}</legend>
      {options.map((o) => (
        <label key={o.value} className="choiceCard">
          <input type="radio" name={name} value={o.value} defaultChecked={o.value === defaultValue} required />
          <span>
            <strong>{o.label}</strong>
            {o.hint && <small>{o.hint}</small>}
          </span>
        </label>
      ))}
    </fieldset>
  )
}
