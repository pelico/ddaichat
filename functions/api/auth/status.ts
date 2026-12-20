import { isAuthenticated, json } from '../../../lib/auth'
import type { Env } from '../../../lib/types'

export const onRequestGet: PagesFunction<Env> = async ({ request, env }) => {
  return json({ authenticated: await isAuthenticated(request, env) })
}
