import { recipeDisplay } from '@parley/core/builtin-display';
import type { RecipeSnapshot } from '@parley/core';
import { appI18n } from '../../../shared/app-locale.js';
import { S } from '../../../shared/strings.js';
import { sessionTag } from '../../lib/participant.js';
import { Popover, PopoverContent, PopoverTrigger } from '../../ui/popover.js';

/**
 * Чип рецепта комнаты в шапке, рядом с режимом (спека рецептов, 6.5): название рецепта на момент создания комнаты, по
 * клику — плейбук ведущего только для чтения. Показывается снимок из карты, а не файл рецепта: правка файла комнату
 * не меняет.
 */
export function RoomRecipeChip({ recipe, startedBy, onOpenSession }: {
  recipe: RecipeSnapshot;
  /** Кто запустил комнату: сессия (`label` — `null`, если её нет в карте) или доска. Нет поля — как раньше. */
  startedBy?: { sessionId: string; label: string | null } | 'board' | undefined;
  onOpenSession?: (id: string) => void;
}): JSX.Element {
  const { name } = recipeDisplay(recipe, appI18n.locale);
  return (
    <div data-room-recipe="" className="flex min-w-0 items-center text-xs">
      <Popover>
        <PopoverTrigger asChild>
          <button
            type="button"
            title={startedBy === undefined ? S.recipes.chip(name) : startedBy === 'board' ? S.recipes.chipFromBoard(name) : S.recipes.chipStarted(name, sessionTag(startedBy.sessionId))}
            className="inline-flex h-7 max-w-[260px] min-w-0 items-center rounded-full border border-border px-3 text-xs hover:bg-foreground/7"
          >
            <span className="truncate">{name}</span>
          </button>
        </PopoverTrigger>
        <PopoverContent
          role="group"
          aria-label={S.recipes.playbookFor(name)}
          align="start"
          collisionPadding={8}
          className="max-h-[min(24rem,var(--radix-popover-content-available-height))] w-96 max-w-[calc(100vw-1rem)] space-y-2 overflow-y-auto text-xs"
        >
          {startedBy === undefined ? null : startedBy === 'board'
            ? <p data-recipe-started-by="" className="m-0 truncate text-muted-foreground">{S.recipes.startedFromBoard}</p>
            : startedBy.label === null
              ? <p data-recipe-started-by="" className="m-0 truncate text-muted-foreground">{S.recipes.startedByGone(sessionTag(startedBy.sessionId))}</p>
              : (
                <button
                  type="button"
                  data-recipe-started-by=""
                  title={S.recipes.startedBy(sessionTag(startedBy.sessionId), startedBy.label)}
                  onClick={() => onOpenSession?.(startedBy.sessionId)}
                  className="block w-full min-w-0 truncate text-left text-muted-foreground hover:text-foreground"
                >
                  {S.recipes.startedBy(sessionTag(startedBy.sessionId), startedBy.label)}
                </button>
              )}
          <p className="m-0 break-words font-semibold">{S.recipes.playbookFor(name)}</p>
          {recipe.playbook.trim() === ''
            ? <p className="m-0 text-muted-foreground">{S.recipes.noPlaybook}</p>
            : <pre data-recipe-playbook className="m-0 whitespace-pre-wrap break-words font-sans">{recipe.playbook}</pre>}
        </PopoverContent>
      </Popover>
    </div>
  );
}
