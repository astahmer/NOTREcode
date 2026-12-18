/**
 * Opens `url` from code as a pressed link would (the terminal draws its own): a real link, so whatever the page does with
 * a link's press (the installed app sends it to the default browser) holds here too.
 */
export const openLink = (url: string): void => {
  const link = document.createElement('a')
  link.href = url
  link.target = '_blank'
  link.rel = 'noopener'
  link.hidden = true
  document.body.append(link)
  link.click()
  link.remove()
}
