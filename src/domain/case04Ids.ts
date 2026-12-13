// Source and slice primary keys are global. Case #04 normally uses its template IDs,
// but a later import of the sample may need a free namespace for the whole set.
export function case04StoredId(templateId: string, namespace: number): string {
  if (namespace === 0) return templateId;
  const suffix = namespace === 1 ? '' : `_${namespace}`;
  return templateId.replace(/^(SRC|SLC)-/, `$1-CASE04${suffix}-`);
}

// Use only for template lookups. Links, citations, and API calls keep the stored ID.
export function case04TemplateId(storedId: string): string {
  return storedId.replace(/^(SRC|SLC)-CASE04(?:_\d+)?-(\d+)$/, '$1-$2');
}
