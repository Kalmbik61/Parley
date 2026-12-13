import { S } from '../../shared/strings.js';

/** Kimi и Qwen под общей песочницей идут одним ходом: их сессию нельзя подтолкнуть, и это важно знать до запуска. */
const ONE_TURN = new Set(['kimi', 'qwen']);

/** Строка под выбором провайдера у агента `own`; у остальных провайдеров — ничего. */
export function OneTurnNote({ provider }: { provider: string | null | undefined }): JSX.Element | null {
  if (provider == null || !ONE_TURN.has(provider)) return null;
  return <p className="m-0 text-xs text-muted-foreground" data-own-one-turn="">{S.board.dispatch.ownOneTurn}</p>;
}
