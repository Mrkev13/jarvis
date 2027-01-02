# Jarvis – náhled použitého kontextu (MRK-265)

Pod odpovědí Jarvise je sbalený řádek **Použitý kontext**: které oblasti Hubu model dostal a které read nástroje
v tomto požadavku opravdu zavolal (u prázdného výsledku „bez dat“).

- Zdroj: `backend/answer_context.py` z `ai_feedback.AnswerTrace` (sekce CURRENT STATE + kola toolů) a výsledků read
  toolů v konverzaci požadavku. Vrací `/chat` jako `context: {modules: [...], tools: [{name, label, empty}]}`.
- **Jen metadata z vlastních registrů** (`module_registry`, `tool_registry`): žádný prompt, argumenty ani výsledky
  toolů, systémové instrukce, reasoning ani secrets. Neznámý název se zahodí; zápisové tooly se neuvádějí.
- **Finance nikdy** (MRK-60): oblasti z `finance_ai_policy.AI_EXCLUDED_AREAS` se vynechají.
- Nic nového se neukládá (žádná migrace). U odpovědi otevřené z historie UI řekne, že přehled není k dispozici.
- Rychlé deterministické odpovědi bez LLM (MRK-262) a čekající změny náhled nemají.
- Testy: `backend/tests/test_answer_context.py`, `frontend/lib/answerContext.test.mjs`, UI `ui-check.mjs` (MRK-265).
