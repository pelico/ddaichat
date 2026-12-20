import { json } from '../../../../lib/auth'
import { getModel } from '../../../../lib/db'
import { testModel } from '../../../../lib/upstream'
import type { Env, PublicModel } from '../../../../lib/types'

type Ctx = PagesFunction<Env, string, { id: string }>

// POST /api/models/:id/test - 测试连通性
export const onRequestPost: Ctx = async ({ env, params }) => {
  const model = await getModel(env, params.id)
  if (!model) return json({ error: '模型不存在' }, 404)
  const result = await testModel(env, model as PublicModel)
  return json(result)
}
