import { pageCode } from '@notrecode/web-plugin/page-part'
import { PluginComposer } from '@notrecode/web-plugin/composer'
import { Effect, Stream } from 'effect'
import { composerRequest } from '@notrecode/web-plugin/composer-requests'

/**
 * The thread composer, lent to every plugin island (`@notrecode/web-plugin/composer`): the field's element loads with the first lent field drawn,
 * its `@` and `/` list with the first draft that asks for it, in the chunks the thread composer already uses.
 */
export const lendComposer = () =>
  PluginComposer.lend({
    complete: element =>
      Stream.unwrap(
        pageCode(() => Promise.all([import('@notrecode/threads/web/composer-editor'), import('@notrecode/threads/web/mention-asked')])).pipe(
          Effect.map(([editor, mentions]) => {
            editor.defineComposerEditor()
            return mentions.mentionsWhenAsked({ element })
          }),
        ),
      ),
    browse: menuId => composerRequest({ _tag: 'OpenCommands', menuId }),
  })
