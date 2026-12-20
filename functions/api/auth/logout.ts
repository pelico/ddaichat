import { json } from '../../../lib/auth'
import { CLEAR_COOKIE } from '../../../lib/auth'

export const onRequestPost: PagesFunction = async () => {
  return json({ ok: true }, 200, { 'Set-Cookie': CLEAR_COOKIE })
}
