import { createContext, useContext, type HTMLAttributes, type JSX, type ReactNode } from 'react'

type Level = 2 | 3 | 4 | 5 | 6

/** DSH titles the plugin and component pages with an h3, so their sections start at h4; a dialog titled with an h2 starts them at h3. */
const SectionLevel = createContext<Level>(4)

export function SectionLevelProvider(props: { level: Level; children: ReactNode }): JSX.Element {
  return <SectionLevel.Provider value={props.level}>{props.children}</SectionLevel.Provider>
}

/** A section heading at the level of its surroundings; `group` places it one level deeper, under a section. */
export function Heading({ group = false, ...props }: HTMLAttributes<HTMLHeadingElement> & { group?: boolean }): JSX.Element {
  const level = Math.min(6, useContext(SectionLevel) + (group ? 1 : 0))
  const Tag = `h${level}` as 'h2'
  return <Tag {...props} />
}
