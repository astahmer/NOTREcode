import { buttonClasses } from './button-classes.ts'
import { type KitEntry, kitLayout } from './kit.ts'
import { searchField } from './search-field.ts'

export const searchFieldKit: KitEntry = {
  id: 'search-field',
  title: 'Search field',
  group: 'Forms',
  source: "import { searchField } from '@notrecode/web-plugin/search-field'",
  covers: ['@notrecode/web-plugin/search-field'],
  description: 'A list’s search input in a wrapping row with its actions; 44 px tall on a phone.',
  keywords: ['search', 'filter', 'query', 'input'],
  props: [{ name: 'searchField', type: 'string', description: 'The class for an input with type=search and an aria-label.' }],
  usage: "h.input.attr('type', 'search').attr('aria-label', 'Search skills').class(searchField)",
  examples: [
    {
      id: 'with-action',
      label: 'Beside an action',
      states: ['default'],
      code: "h.input.attr('type', 'search').attr('aria-label', 'Search skills').attr('placeholder', 'Search skills').class(searchField)",
      render: h =>
        h.div
          .class(kitLayout.row)
          .children(
            h.input.attr('type', 'search').attr('aria-label', 'Search skills').attr('placeholder', 'Search skills').class(searchField),
            h.button.attr('type', 'button').class(buttonClasses.secondarySm).children('Search'),
          ),
    },
  ],
}
