import { chromeMasks } from './agent-glyphs.ts'
import { agentTile } from './agent-tile.ts'
import { Identity, Meta } from './identity.ts'
import { type KitEntry, kitLayout } from './kit.ts'
import { ProfilePictures } from './profile-pictures.ts'
import { projectHueOf, projectInitialsOf, projectMarkClass } from './project-mark.ts'
import { viewToneClassOf } from './view-tint.ts'

const picture =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 20 20'%3E%3Crect width='20' height='20' fill='%23789'/%3E%3Ccircle cx='10' cy='8' r='4' fill='%23fff'/%3E%3Cpath d='M2 20a8 8 0 0 1 16 0' fill='%23fff'/%3E%3C/svg%3E"

export const identityKit: KitEntry = {
  id: 'identity',
  title: 'Identity tile',
  group: 'Display',
  source: "import { Identity, Meta } from '@notrecode/web-plugin/identity'",
  covers: [
    '@notrecode/web-plugin/identity',
    '@notrecode/web-plugin/agent-tile',
    '@notrecode/web-plugin/agent-glyphs',
    '@notrecode/web-plugin/profile-pictures',
    '@notrecode/web-plugin/project-mark',
    '@notrecode/web-plugin/view-tint',
  ],
  description: 'Whose a row is: a person as a round tile or their picture, an agent as a square one, a view in its tone. One id keeps one colour everywhere.',
  keywords: ['avatar', 'face', 'agent', 'initial', 'tint', 'picture'],
  usage: "const who = Identity.of(id)\nh.span.class(who.className).attr('data-agent', String(who.agent)).children(who.initial)",
  examples: [
    {
      id: 'people-and-agents',
      label: 'A person is round, an agent square',
      states: ['default', 'variant'],
      code: "h.span.class(who.className).attr('data-agent', String(who.agent)).attr('aria-hidden', 'true').children(who.initial)",
      render: h =>
        h.div.class(kitLayout.row).children(
          ...['person:ada', 'person:grace', 'agent:coder', 'agent:reviewer'].map(id => {
            const who = Identity.of(id)
            return h.span.class(who.className).attr('data-agent', String(who.agent)).attr('aria-hidden', 'true').children(who.initial)
          }),
        ),
    },
    {
      id: 'agent-tiles',
      label: 'Agent tiles: a letter or its glyph, 20 or 28 px',
      states: ['size', 'variant'],
      code: "agentTile(h, { glyph: 'terminal', name: 'Coder', tone: 2, large: true })",
      render: h =>
        h.div
          .class(kitLayout.row)
          .children(
            agentTile(h, { glyph: '', name: 'Coder', tone: 0 }),
            agentTile(h, { glyph: 'terminal', name: 'Coder', tone: 2 }),
            agentTile(h, { glyph: '', name: 'Reviewer', tone: 4, large: true }),
            agentTile(h, { glyph: 'terminal', name: 'Reviewer', tone: 5, large: true }),
          ),
    },
    {
      id: 'picture',
      label: "A person's picture, before their name and over their initial",
      states: ['variant'],
      code: 'ProfilePictures.face(h, url)',
      render: h =>
        h.div.class(kitLayout.row).children(
          ProfilePictures.face(h, picture),
          'Ada',
          h.span
            .class(`${Identity.of('person:ada').className} ${ProfilePictures.styles.holder}`)
            .attr('aria-hidden', 'true')
            .children('A', ...ProfilePictures.photo(h, picture)),
        ),
    },
    {
      id: 'view-tones',
      label: 'The tone a plugin or a view wears',
      states: ['variant'],
      code: 'h.span.class(viewToneClassOf({ id: view.id, plugin: view.plugin })).children(icon)',
      render: h => h.div.class(kitLayout.row).children(...['threads', 'inbox', 'runs', 'board'].map(id => h.span.class(viewToneClassOf({ id })).children(id))),
    },
    {
      id: 'project-marks',
      label: "A project's two letters in the hue its name picks, 18 or 16 px",
      states: ['size', 'variant'],
      code: "h.span.class(`${projectMarkClass.box} ${projectMarkClass.small} ${projectMarkClass.wash}`).style({ '--project-hue': String(projectHueOf(name)) }).children(projectInitialsOf(name))",
      render: h =>
        h.div.class(kitLayout.row).children(
          ...(['regular', 'small'] as const).flatMap(size =>
            ['notrecode', 'web-app', 'docs'].map(name =>
              h.span
                .class(`${projectMarkClass.box} ${projectMarkClass[size]} ${projectMarkClass.wash}`)
                .attr('aria-hidden', 'true')
                .style({ '--project-hue': String(projectHueOf(name)) })
                .children(projectInitialsOf(name)),
            ),
          ),
        ),
    },
    {
      id: 'directory-marks',
      label: "The Agents directory's own marks",
      states: ['variant'],
      code: "h.span.class(chromeMasks.lock).attr('aria-hidden', 'true')",
      render: h => h.div.class(kitLayout.row).children(...Object.values(chromeMasks).map(mask => h.span.class(mask).attr('aria-hidden', 'true'))),
    },
    {
      id: 'meta-line',
      label: 'A meta line and its one separator',
      states: ['default'],
      code: "Meta.join(['You', 'now', null, 'commit 373bd54b'], () => h.span.class(Meta.sep).children('·'))",
      render: h =>
        h.div.children(...Meta.join(['You', 'now', null, 'commit 373bd54b'], () => h.span.class(Meta.sep).attr('aria-hidden', 'true').children('·'))),
    },
  ],
}
