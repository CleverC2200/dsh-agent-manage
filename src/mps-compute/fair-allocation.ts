export interface FairDemand {
  id: string
  quantity: number
  resources: string[]
}
export interface FairCapacity {
  id: string
  quantity: number
}
type Edge = { to: number; reverse: number; capacity: number; original: number }

function allocationNetwork(demands: FairDemand[], capacities: FairCapacity[]) {
  const sink = demands.length + capacities.length + 1
  const graph: Edge[][] = Array.from({ length: sink + 1 }, () => [])
  const add = (from: number, to: number, capacity: number) => {
    const edge = { to, reverse: graph[to].length, capacity, original: capacity }
    graph[from].push(edge)
    const reverse = { to: from, reverse: graph[from].length - 1, capacity: 0, original: 0 }
    graph[to].push(reverse)
    return edge
  }
  const capacityIndex = new Map(capacities.map((resource, index) => [resource.id, demands.length + 1 + index]))
  const sourceEdges = demands.map((_, index) => add(0, index + 1, 0))
  const assignments = demands.flatMap((demand, index) => {
    const eligible = [...new Set(demand.resources)].flatMap(resourceId => {
      const target = capacityIndex.get(resourceId)
      return target === undefined ? [] : [{ resourceId, target }]
    })
    return eligible.map(({ resourceId, target }) => ({
      demandId: demand.id,
      resourceId,
      index,
      count: eligible.length,
      edge: add(index + 1, target, 0)
    }))
  })
  const sinks = capacities.map((resource, index) => add(demands.length + 1 + index, sink, resource.quantity))
  const tolerance =
    Math.max(
      1,
      demands.reduce((sum, row) => sum + row.quantity, 0)
    ) * 1e-12
  const level = new Int32Array(graph.length)
  const next = new Int32Array(graph.length)
  const queue = new Int32Array(graph.length)
  const fill = () => {
    while (true) {
      level.fill(-1)
      level[0] = 0
      let tail = 1
      for (let position = 0; position < tail; position++) {
        for (const edge of graph[queue[position]]) {
          if (edge.capacity > tolerance && level[edge.to] < 0) {
            level[edge.to] = level[queue[position]] + 1
            queue[tail++] = edge.to
          }
        }
      }
      if (level[sink] < 0) break
      next.fill(0)
      const send = (node: number, amount: number): number => {
        if (node === sink) return amount
        for (; next[node] < graph[node].length; next[node]++) {
          const edge = graph[node][next[node]]
          if (edge.capacity <= tolerance || level[edge.to] !== level[node] + 1) continue
          const pushed = send(edge.to, Math.min(amount, edge.capacity))
          if (pushed > tolerance) {
            edge.capacity -= pushed
            graph[edge.to][edge.reverse].capacity += pushed
            return pushed
          }
        }
        return 0
      }
      while (send(0, Number.MAX_SAFE_INTEGER) > tolerance) {
        continue
      }
    }
  }
  const setFlow = (edge: Edge, capacity: number, flow: number) => {
    edge.capacity = capacity - flow
    graph[edge.to][edge.reverse].capacity = flow
  }
  const run = (targets: Float64Array) => {
    for (const edge of sinks) setFlow(edge, edge.original, 0)
    for (let index = 0; index < sourceEdges.length; index++) setFlow(sourceEdges[index], targets[index], 0)
    for (const { edge, index, count } of assignments) {
      const source = sourceEdges[index]
      const destination = sinks[edge.to - demands.length - 1]
      const capacity = targets[index] / count
      const available = Math.min(Number.MAX_SAFE_INTEGER, source.capacity, capacity, destination.capacity)
      const pushed = available > tolerance ? available : 0
      edge.original = capacity
      setFlow(edge, capacity, pushed)
      source.capacity -= pushed
      graph[source.to][source.reverse].capacity += pushed
      destination.capacity -= pushed
      graph[sink][destination.reverse].capacity += pushed
    }
    if (sourceEdges.every(edge => edge.capacity <= tolerance)) {
      level.fill(-1)
      return true
    }
    fill()
    if (sourceEdges.some(edge => edge.capacity > tolerance)) {
      for (const { edge, index } of assignments) {
        edge.capacity += targets[index] - edge.original
        edge.original = targets[index]
      }
      fill()
    }
    return sourceEdges.every(edge => edge.capacity <= tolerance)
  }
  return {
    run,
    blocked: (index: number) => level[index + 1] >= 0,
    allocations: () =>
      assignments.map(({ demandId, resourceId, edge }) => ({
        demandId,
        resourceId,
        quantity: Math.max(0, edge.original - edge.capacity)
      }))
  }
}

export function fairAllocate(rawDemands: FairDemand[], rawCapacities: FairCapacity[], reserved: ReadonlyMap<string, number> = new Map()) {
  const valid = (value: number) => Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER
  if (rawDemands.some(row => !row.id || !valid(row.quantity)) || rawCapacities.some(row => !row.id || !valid(row.quantity))) throw Error('产能与需求必须为非负有限数')
  if (new Set(rawDemands.map(row => row.id)).size !== rawDemands.length || new Set(rawCapacities.map(row => row.id)).size !== rawCapacities.length)
    throw Error('需求与资源编号必须唯一')
  const demands = rawDemands.filter(row => row.quantity > 0).toSorted((a, b) => a.id.localeCompare(b.id))
  const capacities = rawCapacities.toSorted((a, b) => a.id.localeCompare(b.id))
  const fixed = new Float64Array(demands.length).fill(-1)
  const amounts = new Float64Array(demands.length)
  let remainingCount = demands.length
  for (const [index, demand] of demands.entries()) {
    const quantity = reserved.get(demand.id)
    if (quantity === undefined) continue
    fixed[index] = quantity
    remainingCount--
  }
  const targets = (rate: number) => {
    for (let i = 0; i < demands.length; i++) amounts[i] = fixed[i] < 0 ? demands[i].quantity * rate : fixed[i]
    return amounts
  }
  const network = allocationNetwork(demands, capacities)
  let floor = 0
  while (remainingCount) {
    if (network.run(targets(1))) break
    let low = floor
    let high = 1
    for (let iteration = 0; iteration < 42; iteration++) {
      const middle = (low + high) / 2
      if (network.run(targets(middle))) low = middle
      else high = middle
    }
    const rate = Math.max(floor, low - 1e-10)
    network.run(targets(Math.min(1, high + 1e-8)))
    const previousCount = remainingCount
    for (let i = 0; i < demands.length; i++) {
      if (fixed[i] < 0 && network.blocked(i)) {
        fixed[i] = demands[i].quantity * rate
        remainingCount--
      }
    }
    if (remainingCount === previousCount) throw Error('公平分配未找到有效产能瓶颈')
    floor = rate
  }
  if (!remainingCount) network.run(fixed)
  const remaining = new Map(capacities.map(row => [row.id, row.quantity]))
  const remainingDemand = new Map(demands.map(row => [row.id, row.quantity]))
  const allocations = network.allocations().flatMap(row => {
    const capacity = remaining.get(row.resourceId) ?? 0
    const demand = remainingDemand.get(row.demandId) ?? 0
    const quantity = Math.min(row.quantity, capacity, demand) * (1 - 1e-12)
    remaining.set(row.resourceId, Math.max(0, capacity - quantity))
    remainingDemand.set(row.demandId, Math.max(0, demand - quantity))
    return quantity > 0 ? [{ ...row, quantity }] : []
  })
  const totals = new Map<string, number>()
  for (const row of allocations) totals.set(row.demandId, (totals.get(row.demandId) ?? 0) + row.quantity)
  return {
    allocations,
    demands: rawDemands.map(row => {
      const allocated = totals.get(row.id) ?? 0
      return {
        id: row.id,
        allocated,
        unfulfilled: Math.max(0, row.quantity - allocated),
        rate: row.quantity > 0 ? allocated / row.quantity : 1
      }
    }),
    resources: capacities.map(row => ({
      id: row.id,
      capacity: row.quantity,
      allocated: row.quantity - (remaining.get(row.id) ?? row.quantity)
    }))
  }
}
