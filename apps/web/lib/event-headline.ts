// Exact titles keep model numbers, actions and version punctuation. A company name,
// a date or a rolling roundup headline alone cannot identify a specific event.
export function specificEventHeadline(
  title: string,
  day: string,
  discoveryOrganizations?: ReadonlySet<string>,
): string | null {
  const headline = title.normalize('NFKC').trim().replace(/\s+/g, ' ');
  const normalized = headline.toLowerCase();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  if (
    /周报|日报|快讯汇总|每日简报|盘点|\b(?:roundup|round-up|daily digest|weekly digest)\b/u.test(
      normalized,
    )
  )
    return null;
  const action =
    /发布|推出|上线|开源|披露|收购|融资|投产|签署|批准|生效|宣布|成立|发射|交付|完成|发表|发现|召回|部署|下线|停产|\b(?:launch(?:es|ed|ing)?|releas(?:e|es|ed|ing)|publish(?:es|ed|ing)?|introduc(?:e|es|ed|ing)|unveil(?:s|ed|ing)?|announc(?:e|es|ed|ing)|acquir(?:e|es|ed|ing)|rais(?:e|es|ed|ing)|approv(?:e|es|ed|ing)|open.source[sd]?|deploy(?:s|ed|ing)?|ship(?:s|ped|ping)?)\b/u;
  const verb = action.exec(normalized);
  if (!verb) return null;
  const han = normalized.match(/\p{Script=Han}/gu)?.length ?? 0;
  const words = normalized.match(/[a-z0-9]+/g)?.length ?? 0;
  if (han + 2 * words < 12) return null;
  if (discoveryOrganizations) {
    // Radar checks each record's organization separately. A discovery result
    // only carries the publisher's headline. A generic announcement can be
    // identical across companies, including on the same day.
    const subject = normalized
      .slice(0, verb.index)
      .replace(/(?:正式|今日|\bofficially)\s*$/u, '')
      .trim();
    if (!discoveryOrganizations.has(subject)) {
      // Also admit a model launch with an explicit product designation, e.g.
      // Aurora X1 or GPT-6. A reporting quarter or year is not a product.
      const object = headline.slice(verb.index + verb[0].length);
      const product =
        /\b[A-Z][A-Za-z]{2,}[ -](?!(?:Q[1-4]|H[12]|FY\d+|20\d\d)\b)(?:[A-Za-z]+-?)?\d+(?:\.\d+)*(?![A-Za-z0-9])/u;
      const technology =
        /模型|芯片|处理器|加速器|推理引擎|\b(?:models?|chips?|processors?|accelerators?|engines?)\b/iu;
      const release = /^(?:发布|推出|上线|开源|launch|releas|introduc|unveil|ship)/u;
      if (!release.test(verb[0]) || !product.test(object) || !technology.test(object)) return null;
    }
  }
  return JSON.stringify([day, normalized]);
}
