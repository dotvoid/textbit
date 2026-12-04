if (typeof document !== 'undefined') {
  const id = 'textbit-keyframes'

  if (!document.getElementById(id)) {
    const style = document.createElement('style')
    style.id = id

    /**
     * What textbit needs without any stylesheet. The look of the editor is in
     * @dotvoid/textbit-styles, or a host's own CSS, through data-tb and tb-*.
     */
    style.textContent = [
      // The block caret blinks
      '@keyframes block-caret-blink{0%,100%{opacity:1}50%{opacity:0}}',
      /**
       * Marks that show state and are only paint, so they would not show at
       * all without a stylesheet: other people's carets and selections in
       * their colour, an agent's bar and tint, a block selection, and where a
       * drop or upload goes. In :where(), so any stylesheet wins.
       */
      ':where([data-tb="presence-caret"],[data-tb="presence-label"])'
      + '{background:var(--tb-presence-color,gray)}',
      ':where([data-tb="presence-selection"])'
      + '{background:var(--tb-presence-color,gray);opacity:.5}',
      ':where([data-tb="agent-marker"]){background:var(--tb-agent-color,#7c3aed)}',
      ':where(.tb-agent-change:not(.tb-agent-fading))'
      + '{background:color-mix(in srgb,var(--tb-agent-color,#7c3aed) 18%,transparent)}',
      ':where(.tb-block-selected){outline:2px solid Highlight;outline-offset:2px}',
      ':where([data-tb="drop-marker"]){height:3px;background:rgb(191,191,191)}',
      ':where([data-tb="drop-marker"][data-dragover="around"]){background:rgba(191,191,191,.4)}',
      ':where([data-tb="upload-marker"]){border:1px dashed rgba(128,128,128,.6)}'
    ].join('')

    document.head.appendChild(style)
  }
}
