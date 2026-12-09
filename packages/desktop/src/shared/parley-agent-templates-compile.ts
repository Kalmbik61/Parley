/**
 * Compile-time check that `@parley/core/parley-agent-templates` resolves from the desktop
 * package without Node-only dependencies. The import is type-only and the file emits nothing.
 */
import type { PARLEY_AGENT_TEMPLATES } from '@parley/core/parley-agent-templates';

type TemplateMode = (typeof PARLEY_AGENT_TEMPLATES)[number]['mode'];
type TemplateColor = (typeof PARLEY_AGENT_TEMPLATES)[number]['color'];
type TemplateTool = (typeof PARLEY_AGENT_TEMPLATES)[number]['tools'][number];

const _mode: 'reads' | 'session' | 'own' = {} as TemplateMode;
const _color: 'clay' | 'olive' | 'slate' | 'plum' | 'ochre' | 'teal' = {} as TemplateColor;
const _tool: 'files' | 'git' = {} as TemplateTool;

void _mode;
void _color;
void _tool;

export {};
