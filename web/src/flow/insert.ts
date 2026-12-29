import { EditorSelection } from '@codemirror/state'
import type { Command } from '@codemirror/view'
import { templateBlock } from './model'

/** Inserts the v1 attention-flow template at the cursor/selection as its own fenced block. */
export function insertFlowTemplate(): Command {
  return (view) => {
    if (view.composing) return false
    const { from, to } = view.state.selection.main
    const lineFrom = view.state.doc.lineAt(from).from
    const lineTo = view.state.doc.lineAt(to).to
    const prefix = from > lineFrom && view.state.sliceDoc(from - 1, from) !== '\n' ? '\n' : ''
    const suffix = to < lineTo && view.state.sliceDoc(to, to + 1) !== '\n' ? '\n' : ''
    const insert = prefix + templateBlock() + suffix
    view.dispatch({
      changes: { from, to, insert },
      selection: EditorSelection.cursor(from + insert.length),
      scrollIntoView: true,
      userEvent: 'input',
    })
    return true
  }
}
