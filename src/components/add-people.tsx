"use client";

import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { useAccount, useApp } from "./providers";
import { button, card } from "./ui";

export function AddPeople({ already, onAdd, onClose }: { already: string[]; onAdd: (ids: string[]) => void; onClose: () => void }) {
  const { api } = useApp();
  const { user } = useAccount();
  const people = useQuery({ queryKey: ["connections", user?.id], queryFn: api.connections });
  const [picked, setPicked] = useState<string[]>([]);
  const others = people.data?.filter((p) => !already.includes(p.id)) ?? [];

  return (
    <div className="fixed inset-0 z-30 flex items-center justify-center bg-black/70 p-4" role="dialog" aria-label="Add person">
      <div className={`${card} max-h-full w-full max-w-sm space-y-3 overflow-auto`}>
        <h2 className="font-semibold">Add person</h2>
        {others.length === 0 && <p className="text-slate-400">Everybody you know is already here.</p>}
        {others.map((person) => (
          <label key={person.id} className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={picked.includes(person.id)}
              onChange={(event) => setPicked(event.target.checked ? [...picked, person.id] : picked.filter((id) => id !== person.id))}
            />
            {person.display_name}
          </label>
        ))}
        <div className="flex gap-2">
          <button
            type="button"
            className={button.success}
            disabled={picked.length === 0}
            onClick={() => {
              onAdd(picked);
              onClose();
            }}
          >
            Add
          </button>
          <button type="button" className={button.quiet} onClick={onClose}>
            Cancel
          </button>
        </div>
      </div>
    </div>
  );
}
