import { json } from '../../../../lib/auth'
import { getModel } from '../../../../lib/db'
import { testModel } from '../../../../lib/upstream'
import type { Env } from '../../../../lib/types'

type Ctx = PagesFunction<Env, string, { id: string }>

// POST /api/models/:id/test - 测试连通性（使用库中已保存的配置）
export const onRequestPost: Ctx = async ({ env, params }) => {
  const model = await getModel(env, String(params.id))
  if (!model) return json({ error: '模型不存在' }, 404)
  const result = await testModel(model)
  return json(result)
}
