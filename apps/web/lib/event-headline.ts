// Exact titles keep model numbers, actions and version punctuation. A company name,
// a date or a rolling roundup headline alone cannot identify a specific event.
export function specificEventHeadline(title: string, day: string): string | null {
  const normalized = title.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  if (
    /周报|日报|快讯汇总|每日简报|盘点|\b(?:roundup|round-up|daily digest|weekly digest)\b/u.test(
      normalized,
    )
  )
    return null;
  const action =
    /发布|推出|上线|开源|披露|收购|融资|投产|签署|批准|生效|宣布|成立|发射|交付|完成|发表|发现|召回|部署|下线|停产|\b(?:launch(?:es|ed|ing)?|releas(?:e|es|ed|ing)|publish(?:es|ed|ing)?|introduc(?:e|es|ed|ing)|unveil(?:s|ed|ing)?|announc(?:e|es|ed|ing)|acquir(?:e|es|ed|ing)|rais(?:e|es|ed|ing)|approv(?:e|es|ed|ing)|open.source[sd]?|deploy(?:s|ed|ing)?|ship(?:s|ped|ping)?)\b/u;
  if (!action.test(normalized)) return null;
  const han = normalized.match(/\p{Script=Han}/gu)?.length ?? 0;
  const words = normalized.match(/[a-z0-9]+/g)?.length ?? 0;
  if (han + 2 * words < 12) return null;
  return JSON.stringify([day, normalized]);
}
