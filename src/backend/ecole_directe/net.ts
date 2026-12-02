// ED egress — ÉcoleDirecte blocks the default Workers fetch IP pool
// ("Accès par relais non autorisé"). The EGRESS VPC binding routes the same
// requests through Cloudflare Gateway (Workers VPC / cf1:network), which
// leaves via a different egress pool. Falls back to the global fetch when
// the binding is absent (local dev, older deployments).
export function edFetch(env: any, input: any, init?: any): Promise<Response> {
  const egress = env?.EGRESS;
  if (egress && typeof egress.fetch === "function") {
    return egress.fetch(input, init);
  }
  return fetch(input, init);
}
