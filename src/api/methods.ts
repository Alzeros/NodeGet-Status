import type { RpcClient } from './client'
import type { DynamicSummary, StaticData, TaskQueryCondition, TaskQueryResult, TokenInfo } from '../types'

export const listAgentUuids = (c: RpcClient) =>
  c.call<{ uuids?: string[] }>('nodeget-server_list_all_agent_uuid', {}).then(r => r?.uuids || [])

export const staticDataMulti = (c: RpcClient, uuids: string[], fields: string[]) =>
  c.call<StaticData[]>('agent_static_data_multi_last_query', { uuids, fields })

export const dynamicSummaryMulti = (c: RpcClient, uuids: string[], fields: string[]) =>
  c.call<DynamicSummary[]>('agent_dynamic_summary_multi_last_query', { uuids, fields })

export const kvGetMulti = (
  c: RpcClient,
  items: { namespace: string; key: string }[],
  token?: string,
) =>
  c.call<{ namespace: string; key: string; value: unknown }[]>(
    'kv_get_multi_value',
    { namespace_key: items },
    undefined,
    token,
  )

export const kvGetValue = (
  c: RpcClient,
  namespace: string,
  key: string,
  token?: string,
) => c.call<unknown>('kv_get_value', { namespace, key }, undefined, token)

export const kvSetValue = (
  c: RpcClient,
  namespace: string,
  key: string,
  value: unknown,
  token?: string,
) => c.call<{ success?: boolean }>('kv_set_value', { namespace, key, value }, undefined, token)

export const kvDeleteKey = (
  c: RpcClient,
  namespace: string,
  key: string,
  token?: string,
) => c.call<{ success?: boolean }>('kv_delete_key', { namespace, key }, undefined, token)

export const tokenGet = (c: RpcClient, token?: string) =>
  c.call<TokenInfo>('token_get', {}, undefined, token)

export const taskQuery = (
  c: RpcClient,
  conditions: TaskQueryCondition[],
  timeoutMs?: number,
) =>
  c.call<TaskQueryResult[]>(
    'task_query',
    { task_data_query: { condition: conditions } },
    timeoutMs,
  )
