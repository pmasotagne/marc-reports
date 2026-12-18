import type { ReportTemplate } from '../models/types';
export const TEMPLATE_TYPES = ['BIB', 'IEP', 'AUTH'] as const;
export type TemplateType = typeof TEMPLATE_TYPES[number];

export function templateType(template: Partial<ReportTemplate>): TemplateType {
  if (TEMPLATE_TYPES.includes(template.contentType as TemplateType)) return template.contentType as TemplateType;
  const legacy = Array.isArray(template.contentTypes) ? template.contentTypes.find(type => TEMPLATE_TYPES.includes(type as TemplateType)) : null;
  if (legacy) return legacy as TemplateType;
  const tags = String(template.fields || '').split('\n').map(line => line.trim().slice(0, 3));
  if (tags.some(tag => /^8[0-8]\d$/.test(tag) && tag !== '856' && tag !== '880')) return 'IEP';
  if (tags.some(tag => ['400', '410', '411', '450', '670', '675', '678'].includes(tag)) && !tags.includes('245')) return 'AUTH';
  return 'BIB';
}

/** Preserve every legacy shared template as independent templates, one per content type. */
export function expandLegacyTemplates(templates: ReportTemplate[]): ReportTemplate[] {
  const expanded: ReportTemplate[] = [];
  templates.forEach(template => {
    if (!template) return;
    const types = !template.contentType && Array.isArray(template.contentTypes)
      ? TEMPLATE_TYPES.filter(type => template.contentTypes.includes(type)) : [templateType(template)];
    const { contentTypes, ...base } = template;
    const migrationId = base.id || 'import_' + Date.now() + '_' + Math.random().toString(36).slice(2, 10);
    (types.length ? types : [templateType(template)]).forEach(type => {
      expanded.push({ ...JSON.parse(JSON.stringify(base)), id: types.length > 1 ? `${migrationId}_${type}` : base.id, contentType: type });
    });
  });
  return expanded;
}
