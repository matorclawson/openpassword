// The two pages the sign-in callback of a remote MCP server shows. They are served to a browser that may not be
// unlocked, so they stand alone: no asset of the console, and nothing from the request written into them.
import { randomBytes } from 'node:crypto'

const style =
  ':root{color-scheme:light dark}body{margin:0;font:1rem/1.5 system-ui}main{max-width:26rem;margin:12vh auto;padding:1.5rem}' +
  'main>strong{color:#ea4b00;letter-spacing:.08em;text-transform:uppercase}button[data-copy=code]{background:#ea4b00;border:0;color:#fff}' +
  'h1{font-size:1.3rem}output{display:block;font:600 2.6rem ui-monospace,monospace;letter-spacing:.25em;text-align:center;' +
  'padding:1rem;border:1px solid currentColor;border-radius:.5rem;margin:1rem 0;user-select:all}' +
  'button{font:inherit;padding:.6rem 1rem;width:100%;margin-top:.5rem;cursor:pointer}small{display:block;margin-top:1rem}'

function document(title: string, body: string, script = '') {
  const nonce = randomBytes(16).toString('base64')
  return {
    policy:
      "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; style-src 'nonce-" +
      nonce +
      "'" +
      (script ? "; script-src 'nonce-" + nonce + "'" : ''),
    html:
      '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
      '<title>' + title + ' · OpenPassword</title><style nonce="' + nonce + '">' + style + '</style>' +
      '<main><strong>OpenPassword</strong><h1>' + title + '</h1>' + body + '</main>' +
      (script ? '<script nonce="' + nonce + '">' + script + '</script>' : ''),
  }
}

// A value is copied where the browser allows it; where it does not, the button says so and the code can be selected.
const copy =
  "for(const b of document.querySelectorAll('button'))b.onclick=()=>{" +
  "const v=b.dataset.copy==='address'?location.href:document.querySelector('output').textContent;" +
  "const no=()=>{b.textContent=b.dataset.copy==='address'?'Copy did not work: copy the address bar':'Copy did not work: select the code'};" +
  "navigator.clipboard?navigator.clipboard.writeText(v).then(()=>{b.textContent='Copied'},no):no()}"

export const handoffPage = (code: string) =>
  document(
    'Finish where you started',
    '<p>Paste this code into the OpenPassword window where you started this sign-in.</p>' +
      '<output>' + code + '</output>' +
      '<button type="button" data-copy="code">Copy code</button>' +
      '<button type="button" data-copy="address">Copy callback address</button>' +
      '<small>The code lasts 2 minutes and works once; reload this page for a new one. If you did not start this ' +
      'sign-in yourself, close this page and send the code to nobody.</small>',
    copy,
  )

export const stoppedPage = () =>
  document('This sign-in cannot be finished', '<p>It was refused, has expired, or was already used. Start it again in OpenPassword.</p>')
