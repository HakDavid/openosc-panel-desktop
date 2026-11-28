/// <reference lib="dom" />

export const DESKTOP_TITLE = 'OpenOSC Panel Desktop';

function brandPanel(title: string) {
  const labelSelector = 'header span, div.text-lg.font-semibold:has(> svg)';
  const rename = (node: Node) => {
    if (node instanceof Text && node.data.trim() === 'OpenOSC Panel' && node.parentElement?.matches(labelSelector)) {
      node.data = node.data.replace('OpenOSC Panel', title);
    }
  };
  const scan = (node: Node) => {
    rename(node);
    if (!(node instanceof Element)) return;
    if (node.matches(labelSelector)) node.childNodes.forEach(rename);
    node.querySelectorAll(labelSelector).forEach((label) => label.childNodes.forEach(rename));
  };

  scan(document.body);
  // The upstream panel can replace the welcome banner with its connected header.
  new MutationObserver((changes) => {
    for (const change of changes) {
      if (change.type === 'characterData') rename(change.target);
      else change.addedNodes.forEach(scan);
    }
  }).observe(document.body, { childList: true, subtree: true, characterData: true });
}

export const panelBrandingScript = `(${brandPanel.toString()})(${JSON.stringify(DESKTOP_TITLE)})`;
