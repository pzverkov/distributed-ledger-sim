import { useEffect, useRef } from "react";

/** Native dialog: focus is trapped, Escape closes and focus returns to the opener. */
export function Modal(props: { title: string; onClose: () => void; children: React.ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal();
  }, []);
  return (
    <dialog ref={ref} className="modal" onClose={props.onClose} onMouseDown={e => { if (e.target === ref.current) props.onClose(); }}>
      <div className="modalH">
        <h3>{props.title}</h3>
        <button className="btn" onClick={props.onClose}>Close</button>
      </div>
      <div className="modalB">{props.children}</div>
    </dialog>
  );
}
