-- Evidence for one numbered step within a single run.
inductive Phase where
  | settled | awaiting | rejected

inductive Event where
  | pending | success | failure | blocked | skipped

def advance : Phase → Event → Phase
  | .rejected, _ => .rejected
  | _, .failure | _, .blocked => .rejected
  | _, .pending => .awaiting
  | _, .success => .settled
  | s, .skipped => s

def observe (step : Nat) (s : Phase) (e : Nat × Event) : Phase :=
  if e.1 = step then advance s e.2 else s

theorem failureRejects (s : Phase) :
    advance s .failure = .rejected ∧ advance s .blocked = .rejected := by
  cases s <;> exact ⟨rfl, rfl⟩

theorem rejectionIsFinal (step : Nat) (later : List (Nat × Event)) :
    later.foldl (observe step) .rejected = .rejected := by
  induction later with
  | nil => rfl
  | cons e rest ih => simp [observe, advance, ih]

theorem pendingNeedsOwnSuccess (step : Nat) (later : List (Nat × Event))
    (missing : (step, Event.success) ∉ later) :
    later.foldl (observe step) .awaiting ≠ .settled := by
  induction later with
  | nil => intro h; cases h
  | cons e rest ih =>
    obtain ⟨id, event⟩ := e
    simp only [List.mem_cons, not_or] at missing
    have stillPending := ih missing.2
    rw [List.foldl_cons]
    by_cases same : id = step
    · subst id
      cases event <;> simp_all [observe, advance, rejectionIsFinal]
    · simpa [observe, same] using stillPending
