// The pages behind the navbar.

import { $, load, save } from "./util.js";

const shown = new Map(); // page -> what to run when it's opened
let current = null;

export const page = () => current;
export const onPage = (name, run) => shown.set(name, run);
const goers = [];
/** Calls `f` whenever a page is asked for, even the one already open. */
export const onGo = (f) => goers.push(f);

export function go(name) {
  if (!$(`page-${name}`)) name = "home";
  goers.forEach((f) => f());
  const changed = name !== current;
  current = name;
  for (const section of document.querySelectorAll(".page")) section.hidden = section.id !== `page-${name}`;
  for (const button of document.querySelectorAll("[data-page]")) {
    if (button.dataset.page === name) {
      button.setAttribute("aria-current", "page");
      button.scrollIntoView({ block: "nearest", inline: "nearest" });
    } else button.removeAttribute("aria-current");
  }
  if (changed) {
    save("page", name);
    shown.get(name)?.();
  }
}

/** Turns an aside's buttons into tabs for the panels they name. */
export function setUpTabs(aside, opened = () => {}) {
  const buttons = [...aside.querySelectorAll("[data-tab]")];
  const open = (name) => {
    for (const b of buttons) {
      const on = b.dataset.tab === name;
      b.setAttribute("aria-selected", String(on));
      b.tabIndex = on ? 0 : -1;
      $(b.dataset.tab).hidden = !on;
    }
    opened(name);
  };
  aside.setAttribute("role", "tablist");
  for (const b of buttons) {
    b.setAttribute("role", "tab");
    b.setAttribute("aria-controls", b.dataset.tab);
    $(b.dataset.tab).setAttribute("role", "tabpanel");
    b.onclick = () => open(b.dataset.tab);
  }
  aside.addEventListener("keydown", (e) => {
    const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[e.key];
    if (!step) return;
    e.preventDefault();
    const next = buttons.at((buttons.indexOf(document.activeElement) + step) % buttons.length);
    open(next.dataset.tab);
    next.focus();
  });
  open(buttons[0].dataset.tab);
  return open;
}

export function setUpNav() {
  for (const button of document.querySelectorAll("[data-page]")) button.onclick = () => go(button.dataset.page);
  go(load("page", "home"));
}
