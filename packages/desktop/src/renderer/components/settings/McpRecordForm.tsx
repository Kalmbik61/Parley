import { useRef, useState, type FormEvent, type ReactNode } from 'react';
import type { McpRecordDraft, McpRegistryEntry } from '@parley/protocol';
import { S } from '../../../shared/strings.js';
import { Input } from '../../ui/input.js';
import { Button } from '../../ui/button.js';

const selectClass =
  'h-9 w-full min-w-0 rounded-full border border-input bg-background px-3 text-sm disabled:opacity-50';

function newId(name: string, records: McpRegistryEntry[]): string {
  const base =
    name
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 40)
      .replace(/-+$/g, '') || 'mcp-server';
  const taken = new Set(records.map(({ id }) => id));
  if (!taken.has(base)) return base;
  for (let index = 2; ; index++) {
    const suffix = `-${index}`;
    const id = `${base.slice(0, 40 - suffix.length)}${suffix}`;
    if (!taken.has(id)) return id;
  }
}

function Caption({ children }: { children: ReactNode }): JSX.Element {
  return <p className="text-xs text-muted-foreground">{children}</p>;
}

function Field({ label, children }: { label: string; children: ReactNode }): JSX.Element {
  return (
    <label className="grid min-w-0 gap-1">
      <span>{label}</span>
      {children}
    </label>
  );
}

const textareaClass =
  'min-h-14 w-full min-w-0 rounded-md border border-input bg-background px-2 py-1.5 text-sm';
const lines = (value: string): string[] =>
  value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
const field = (data: FormData, name: string): string => String(data.get(name) ?? '');

export function McpRecordForm({
  record,
  records,
  samplingProvider,
  busy,
  error,
  onSave,
  onSignIn,
}: {
  record: McpRegistryEntry | null;
  records: McpRegistryEntry[];
  samplingProvider: string;
  busy: boolean;
  error: string | undefined;
  onSignIn: (id: string, clientId?: string, clientSecret?: string) => Promise<void>;
  onSave: (draft: McpRecordDraft) => Promise<void>;
}): JSX.Element {
  const text = S.mcpSettings;
  const initial = record?.transport;
  const [kind, setKind] = useState<McpRecordDraft['transport']['kind']>(initial?.kind ?? 'stdio');
  const [scope, setScope] = useState<NonNullable<McpRecordDraft['scope']>>(
    record?.scope ?? 'session',
  );
  const [policy, setPolicy] = useState<'ask' | 'allow' | 'list' | 'list-ask'>(
    typeof record?.policy === 'object'
      ? record.policy.others === 'ask'
        ? 'list-ask'
        : 'list'
      : (record?.policy ?? 'ask'),
  );
  const [rowError, setRowError] = useState(false);
  const [env, setEnv] = useState(() =>
    Object.keys(initial?.kind === 'stdio' ? initial.env : {}).map((key, index) => ({ index, key })),
  );
  const [headers, setHeaders] = useState(() =>
    Object.keys(initial !== undefined && initial.kind !== 'stdio' ? initial.headers : {}).map(
      (key, index) => ({ index, key }),
    ),
  );
  const nextRow = useRef(Math.max(env.length, headers.length));
  const envMode = kind === 'stdio';
  const [valueRows, setRows] = envMode ? [env, setEnv] : [headers, setHeaders];
  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (busy) return;
    const data = new FormData(event.currentTarget);
    const values = new Map<string, string>();
    for (const { index } of valueRows) {
      const key = field(data, `key-${index}`).trim();
      if (!key || values.has(key)) {
        setRowError(true);
        return;
      }
      values.set(key, field(data, `secret-${index}`));
    }
    setRowError(false);
    const cwd = field(data, 'cwd').trim();
    const transport: McpRecordDraft['transport'] =
      kind === 'stdio'
        ? {
            kind,
            command: field(data, 'command').trim(),
            args: field(data, 'args') === '' ? [] : field(data, 'args').split(/\r?\n/),
            env: Object.fromEntries(values),
            ...(cwd ? { cwd } : {}),
          }
        : { kind, url: field(data, 'url').trim(), headers: Object.fromEntries(values) };
    void onSave({
      id: record?.id ?? newId(field(data, 'title'), records),
      title: field(data, 'title').trim(),
      transport,
      auth: envMode ? 'none' : (field(data, 'auth') as McpRecordDraft['auth']),
      scope,
      projects: lines(field(data, 'projects')),
      policy:
        policy === 'list'
          ? { allow: lines(field(data, 'allowed')) }
          : policy === 'list-ask'
            ? { allow: lines(field(data, 'allowed')), others: 'ask' }
            : policy,
      sampling: field(data, 'sampling') as McpRecordDraft['sampling'],
      timeoutSec: Number(field(data, 'timeout')),
    });
  };

  return (
    <form
      id="mcp-record-form"
      onSubmit={submit}
      onInvalidCapture={(event) => {
        const details = (event.target as HTMLElement).closest('details');
        if (details) details.open = true;
      }}
      className="min-w-0"
    >
      <fieldset disabled={busy} className="grid min-w-0 gap-2.5">
        {record ? (
          <p className="text-xs text-muted-foreground">
            {text.id}: {record.id}
          </p>
        ) : null}
        <Field label={text.title}>
          <Input name="title" autoFocus defaultValue={record?.title} required maxLength={200} />
        </Field>
        <Field label={text.transportLabel}>
          <select
            className={selectClass}
            value={kind}
            onChange={(event) => {
              const next = event.currentTarget.value as typeof kind;
              if (record === null && (kind === 'stdio') !== (next === 'stdio'))
                setScope(next === 'stdio' ? 'session' : 'shared');
              setKind(next);
            }}
          >
            {Object.entries(text.transport).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </Field>
        {envMode ? (
          <>
            <Field label={text.command}>
              <Input
                name="command"
                defaultValue={initial?.kind === 'stdio' ? initial.command : ''}
                required
              />
            </Field>
            <Field label={text.args}>
              <textarea
                className={textareaClass}
                name="args"
                defaultValue={initial?.kind === 'stdio' ? initial.args.join('\n') : ''}
              />
            </Field>
          </>
        ) : (
          <>
            <Field label={text.url}>
              <Input
                name="url"
                type="url"
                defaultValue={initial?.kind !== 'stdio' ? initial?.url : ''}
                required
              />
            </Field>
            <Field label={text.auth}>
              <select className={selectClass} name="auth" defaultValue={record?.auth ?? 'none'}>
                {Object.entries(text.authValues).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </Field>
          </>
        )}
        <div key={envMode ? 'env' : 'headers'} className="grid min-w-0 gap-2">
          <p className="font-medium">{envMode ? text.env : text.headers}</p>
          {valueRows.map(({ index, key }) => (
            <div key={index} className="grid min-w-0 grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-2">
              <Field label={text.key}>
                <Input name={`key-${index}`} defaultValue={key} maxLength={256} required />
              </Field>
              <Field label={text.secret}>
                <Input
                  name={`secret-${index}`}
                  type="password"
                  autoComplete="new-password"
                  placeholder={key ? text.keepSecret : undefined}
                />
              </Field>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                className="col-span-2 justify-self-end"
                onClick={() => setRows(valueRows.filter((row) => row.index !== index))}
              >
                {text.removeValue}
              </Button>
            </div>
          ))}
          {rowError ? (
            <p role="alert" className="text-xs text-destructive">
              {text.duplicateKey}
            </p>
          ) : null}
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="justify-self-start"
            onClick={() => setRows([...valueRows, { index: nextRow.current++, key: '' }])}
          >
            {text.addValue}
          </Button>
        </div>
        <details className="min-w-0">
          <summary className="cursor-pointer font-medium">{text.advanced}</summary>
          <div className="mt-3 grid min-w-0 gap-3">
            <Field label={text.policy}>
              <select
                className={selectClass}
                value={policy}
                onChange={(event) => setPolicy(event.currentTarget.value as typeof policy)}
              >
                <option value="ask">{text.ask}</option>
                <option value="allow">{text.allow}</option>
                <option value="list">{text.allowList}</option>
                <option value="list-ask">{text.allowListAsk}</option>
              </select>
            </Field>
            {policy === 'list' || policy === 'list-ask' ? (
              <Field label={text.allowedTools}>
                <textarea
                  className={textareaClass}
                  name="allowed"
                  defaultValue={
                    typeof record?.policy === 'object' ? record.policy.allow.join('\n') : ''
                  }
                />
              </Field>
            ) : null}
            <Field label={text.sampling}>
              <select
                className={selectClass}
                name="sampling"
                defaultValue={record?.sampling ?? 'ask'}
              >
                <option value="off">{text.off}</option>
                <option value="ask">{text.ask}</option>
                <option value="allow">{text.allow}</option>
              </select>
            </Field>
            <Caption>{text.samplingHint(samplingProvider)}</Caption>
            <Field label={text.scope}>
              <select
                className={selectClass}
                value={scope}
                onChange={(event) => setScope(event.currentTarget.value as typeof scope)}
              >
                {Object.entries(text.scopeValues).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </Field>
            <Field label={text.projects}>
              <textarea
                className={textareaClass}
                name="projects"
                defaultValue={record?.projects.join('\n')}
                placeholder={text.allProjects}
              />
            </Field>
            {envMode ? (
              <Field label={text.cwd}>
                <Input name="cwd" defaultValue={initial?.kind === 'stdio' ? initial.cwd : ''} />
              </Field>
            ) : null}
            <Field label={text.timeout}>
              <Input
                name="timeout"
                type="number"
                min={1}
                max={1800}
                required
                defaultValue={record?.timeoutSec ?? 600}
              />
            </Field>
            {record?.auth === 'oauth' && !envMode ? (
              <div className="grid min-w-0 gap-2">
                <p>{text.oauthClient}</p>
                <Field label={text.clientId}>
                  <Input name="clientId" disabled={busy} />
                </Field>
                <Field label={text.clientSecret}>
                  <Input
                    name="clientSecret"
                    type="password"
                    autoComplete="new-password"
                    disabled={busy}
                  />
                </Field>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="justify-self-start"
                  disabled={busy}
                  onClick={(event) => {
                    const form = event.currentTarget.form;
                    if (!form) return;
                    const data = new FormData(form);
                    form.querySelector<HTMLInputElement>('[name="clientSecret"]')!.value = '';
                    void onSignIn(record.id, field(data, 'clientId'), field(data, 'clientSecret'));
                  }}
                >
                  {text.signInWithClient}
                </Button>
              </div>
            ) : null}
          </div>
        </details>
        {error !== undefined ? (
          <p role="alert" className="text-xs text-destructive">
            {error}
          </p>
        ) : null}
      </fieldset>
    </form>
  );
}
