// What the agent can do after a connector refusal. The code is the contract and never changes; these words sit
// beside it as `next_step`, are meant to be shown or logged as they are, and may be reworded. A code without an entry
// gets no `next_step`.
const steps: Record<string, string> = {
  telegram_chat_not_allowed: 'Ask the owner to list the chat ID on this Telegram connection.',
  telegram_credential_unavailable:
    'The stored key cannot be used. Ask the owner to add the connection again with a working key.',
  telegram_credential_refused: 'Telegram refused the stored key. Ask the owner to replace it on the connection.',
  telegram_request_invalid:
    'The arguments do not fit this action. Correct them as the connector contract describes; the same request is refused again.',
  telegram_request_refused:
    'Telegram refused this request. Check the arguments before trying again; the same request is likely refused again.',
  telegram_unavailable: 'Telegram did not answer usably. Try again later.',
  telegram_conflict:
    'Something else, such as a webhook or another polling reader, is taking this bot’s updates. Use a bot dedicated to this read.',
  updates_window_truncated:
    'More updates are waiting than one read can cover. Use a bot dedicated to this read, and read more often.',
  updates_cursor_reset:
    'Updates before your cursor were taken by another reader of this bot and cannot be read. Use a bot dedicated to this read.',
  twilio_credential_unavailable:
    'The stored key cannot be used. Ask the owner to add the connection again with the account SID and a working token.',
  twilio_credential_refused: 'Twilio refused the stored key. Ask the owner to replace it on the connection.',
  twilio_request_invalid:
    'The arguments do not fit this action. Correct them as the connector contract describes; the same request is refused again.',
  twilio_request_refused:
    'Twilio refused this request. Check the arguments before trying again; the same request is likely refused again.',
  twilio_unavailable:
    'Twilio did not answer usably, or the read’s arguments do not fit. Check the arguments, then try again later.',
  twilio_resource_unavailable:
    'The connection must list exactly one whatsapp: sender number. Ask the owner to correct the connection.',
  twilio_template_not_allowed: 'Use a template listed on this connection, or ask the owner to list this one.',
  twilio_send_cap_zero:
    'Template messages need a daily send limit of at least 1. Ask the owner for access that sets one.',
  twilio_daily_cap_exhausted:
    'Today’s WhatsApp send limit is used up. Send again after 00:00 UTC, or ask the owner for access with a higher limit.',
  inbound_cursor_expired:
    'The cursor is older than the 15-minute window and the gap cannot be read. Start a new read without a cursor.',
  inbound_window_truncated:
    'More messages arrived in the window than one read covers. Read again more often, so each window holds fewer.',
  send_not_authorized:
    'The send was stopped before it reached Twilio because this access or its connection changed. Check the access, then ask again.',
}

export function refusalNextStep(code: string): { next_step?: string } {
  return Object.hasOwn(steps, code) ? { next_step: steps[code] } : {}
}
