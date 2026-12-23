// Source and slice primary keys are global. Case #04 normally uses its template IDs,
// but a later import of the sample may need a free namespace for the whole set.
export function case04StoredId(templateId: string, namespace: number): string {
  if (namespace === 0) return templateId;
  const suffix = namespace === 1 ? '' : `_${namespace}`;
  return templateId.replace(/^(SRC|SLC)-/, `$1-CASE04${suffix}-`);
}

export function case04ScopedId(templateId: string, scope: number): string {
  if (scope <= 0) return templateId;
  return `${templateId}--c${scope}`;
}

// Use only for template lookups. Links, citations, and API calls keep the stored ID.
export function case04TemplateId(storedId: string): string {
  const stripped = storedId.replace(/--c\d+$/, '');
  return stripped.replace(/^(SRC|SLC)-CASE04(?:_\d+)?-(\d+)$/, '$1-$2');
}

export function isCase04ProjectId(projectId: string | null | undefined): boolean {
  return typeof projectId === 'string' && (projectId === 'case-04-east-alley' || /^case-04-east-alley-\d+$/.test(projectId));
}

