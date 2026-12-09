// The chat box under a channel. Whatever posts a cell, a person here or an agent later,
// goes through the host's one `submit(text)`.
import { EditorState, Prec, type Extension } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { insertNewlineAndIndent } from "@codemirror/commands";
import { insertNewlineContinueMarkup } from "@codemirror/lang-markdown";
import { completionStatus } from "@codemirror/autocomplete";

export type ComposerHost = {
  /** The editor setup shared with cell editing. */
  extensions(): Extension[];
  /** Posts a new cell. */
  submit(text: string): unknown;
  /** Up in an empty composer: edit the last cell. Returns false when there is none. */
  editLast(): boolean;
  /** Escape: hand focus back to the channel. */
  leave(): void;
};

/** Whether `pos` sits inside an open fenced code block. */
function inFence(state: EditorState, pos: number) {
  let fence: string | null = null;
  const upto = state.doc.lineAt(pos).number;
  for (let i = 1; i <= upto; i++) {
    const f = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(state.doc.line(i).text);
    if (!f) continue;
    if (fence === null) fence = f[1];
    else if (f[1][0] === fence[0] && f[1].length >= fence.length && !f[2].trim()) fence = null;
  }
  return fence !== null;
}

export class Composer {
  readonly view: EditorView;
  readonly dom: HTMLElement;
  constructor(
    parent: HTMLElement,
    private host: ComposerHost,
  ) {
    this.dom = document.createElement("div");
    this.dom.id = "composer";
    parent.append(this.dom);
    this.view = new EditorView({ parent: this.dom, state: this.state("") });
  }
  private state(text: string) {
    const send = (v: EditorView) => {
      if (completionStatus(v.state) === "active") return false;
      const { head } = v.state.selection.main;
      if (inFence(v.state, head)) return insertNewlineAndIndent(v);
      this.send();
      return true;
    };
    return EditorState.create({
      doc: text,
      extensions: [
        Prec.highest(
          keymap.of([
            { key: "Enter", run: send },
            { key: "Shift-Enter", run: (v) => insertNewlineContinueMarkup(v) || insertNewlineAndIndent(v) },
            { key: "ArrowUp", run: (v) => !v.state.doc.length && this.host.editLast() },
            {
              key: "Escape",
              run: () => {
                if (completionStatus(this.view.state)) return false;
                this.host.leave();
                return true;
              },
            },
          ]),
        ),
        this.host.extensions(),
        EditorView.contentAttributes.of({ "aria-label": "New note" }),
      ],
    });
  }
  /** Posts what is typed, if anything, and empties the box. */
  send() {
    const text = this.text();
    if (!text.trim()) return;
    this.set("");
    this.host.submit(text);
  }
  text() {
    return this.view.state.doc.toString();
  }
  /** Replaces the draft, starting a fresh undo history. */
  set(text: string) {
    this.view.setState(this.state(text));
    this.view.dispatch({ selection: { anchor: text.length } });
  }
  focus() {
    this.view.focus();
  }
}
