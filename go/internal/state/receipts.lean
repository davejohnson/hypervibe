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

-- One action's resource addresses. True denotes an explicit success.
def consume : List Nat → List (Nat × Bool) → Bool
  | [], remaining => remaining.isEmpty
  | a :: rest, remaining =>
    remaining.contains (a, true) && consume rest (remaining.erase (a, true))

def complete (planned : List Nat) (results : List (Nat × Bool)) : Bool :=
  !planned.isEmpty && consume planned results

theorem exactSuccesses (planned : List Nat) (results : List (Nat × Bool))
    (accepted : consume planned results = true) :
    results.Perm (planned.map (fun a => (a, true))) := by
  induction planned generalizing results with
  | nil =>
    cases results <;> simp_all [consume]
  | cons a rest ih =>
    simp only [consume, Bool.and_eq_true, List.contains_iff_mem] at accepted
    exact (List.perm_cons_erase accepted.1).trans
      (List.Perm.cons (a, true) (ih _ accepted.2))

theorem missingSuccessBlocks (planned : List Nat) (results : List (Nat × Bool))
    (a : Nat) (required : a ∈ planned) (missing : (a, true) ∉ results) :
    complete planned results = false := by
  apply Bool.eq_false_iff.mpr
  intro accepted
  simp only [complete, Bool.and_eq_true] at accepted
  have h := exactSuccesses planned results accepted.2
  exact missing (h.mem_iff.mpr (List.mem_map.mpr ⟨a, required, rfl⟩))
