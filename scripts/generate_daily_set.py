import json
import os
import random
import re
import unicodedata
from datetime import date, timedelta
from typing import List

from openai import OpenAI

# --- CONFIG YOU SHOULD EDIT ---
LETTERS = [
    "A", "B", "C", "D", "E", "F", "G", "H", "I", "J", "L", "M", "N", "Ñ", "O",
    "P", "Q", "R", "S", "T", "U", "V", "X", "Y", "Z",
]

TOPICS = [
    "Astronomía", "Biología", "Música", "Deporte", "Ciencia", "Cine",
    "Historia", "Geografía", "Arte", "Folklore", "Cultura",
]

# The slug written into each question, matching the Topic union in
# src/questions/types.ts. The app groups stats by these, so they must not drift.
TOPIC_SLUGS = {
    "Astronomía": "astronomia",
    "Biología": "biologia",
    "Música": "musica",
    "Deporte": "deporte",
    "Ciencia": "ciencia",
    "Cine": "cine",
    "Historia": "historia",
    "Geografía": "geografia",
    "Arte": "arte",
    "Folklore": "folklore",
    "Cultura": "culturageneral",
}

# Choose when "No. 1" starts (set this to your launch day)
START_DATE = date(2026, 1, 1)

# One file per day, daily/es/YYYY-MM-DD.json, named after the day it is played.
DEFAULT_SETS_DIR = os.getenv("SETS_DIR", "daily/es")
MODEL = os.getenv("OPENAI_MODEL", "gpt-6.2-sol")  # gpt-5 shut down 2026-12-11
MAX_PASSES = 3  # generate -> AI validate/fix -> re-validate
MAX_REPAIRS = 3  # rounds of "rewrite just these letters" before starting over
DEFAULT_BANK_PATH = os.getenv("BANK_PATH", "scripts/used_answers.json")
BANK_MAX_ENTRIES = 60

# Clue length, counted without the "Empieza por X:" prefix. Clues are read
# aloud against the clock, so they must be short. Sets made with gpt-5 had a
# median of 10 words, with 95% at 15 or fewer; gpt-6.2-sol wrote 16-17 when
# not told otherwise. The prompts aim for 6-12 words; longer clues go back
# for a rewrite. These caps reject only ~3% of the gpt-5 clues.
TARGET_CLUE_WORDS = "6 y 12"
MAX_CLUE_WORDS = 15
MAX_CLUE_CHARS = 100

# Difficulty mix per set; medium is the rest. The prompts define each level
# by who would know the answer: easy = anyone who went through secondary
# school, medium = a cultured adult, hard = university or specialist. (Blind
# ratings in Dec 2026 found gpt-6.2-sol writing 6.4 hard per set, up to 11.)
# The model labels each entry; the labels are logged and kept in the file,
# not checked by a separate rating call.
EASY_RANGE = (12, 14)
HARD_RANGE = (2, 3)
LEVELS = ("easy", "medium", "hard")


def game_number_for_today(today_local: date) -> int:
    delta = (today_local - START_DATE).days
    return max(1, delta + 1)


def strip_accents(s: str) -> str:
    return "".join(
        c for c in unicodedata.normalize("NFD", s)
        if unicodedata.category(c) != "Mn"
    )


def normalize_for_letter_check(s: str) -> str:
    # Keep Ñ distinct, but normalize accents otherwise for robust checks.
    s = s.strip()
    s = s.replace("ñ", "Ñ")
    s = s.replace("Ñ", "__ENYE__")
    s = strip_accents(s)
    s = s.replace("__ENYE__", "Ñ")
    return s


def normalize_for_contains_check(s: str) -> str:
    # Looser normalization for "answer in question" check.
    s = s.lower()
    s = s.replace("ñ", "n")
    s = strip_accents(s)
    s = re.sub(r"[^\w\s]", " ", s, flags=re.UNICODE)
    s = re.sub(r"\s+", " ", s).strip()
    return s


def slug_for_topic(value: str) -> str:
    """Map whatever the model wrote ("Cine", "cine", "Cultura General") to a slug."""
    if not isinstance(value, str) or not value.strip():
        raise ValueError("Missing topic")
    key = re.sub(r"[^a-z]", "", strip_accents(value).lower())
    for display, slug in TOPIC_SLUGS.items():
        if key == re.sub(r"[^a-z]", "", strip_accents(display).lower()) or key == slug:
            return slug
    # "Cultura General" and friends: fall back to a prefix match on the slug.
    # Long keys only, so a stray letter cannot be read as a whole topic.
    if len(key) >= 4:
        for slug in TOPIC_SLUGS.values():
            if key.startswith(slug) or slug.startswith(key):
                return slug
    raise ValueError(f"Unknown topic: {value}")


def enforce_letter_constraint(letter: str, question: str, answer: str) -> None:
    q = question.strip()
    a = answer.strip()
    if not q or not a:
        raise ValueError("Empty question/answer")

    m_emp = re.match(r"^\s*Empieza\s+por\s+([A-ZÑ])\s*:\s*", q, flags=re.IGNORECASE)
    m_con = re.match(r"^\s*Contiene\s+la\s+([A-ZÑ])\s*:\s*", q, flags=re.IGNORECASE)

    if not (m_emp or m_con):
        raise ValueError(f"Question must start with 'Empieza por X:' or 'Contiene la X:'. Got: {q}")

    q_letter = (m_emp.group(1) if m_emp else m_con.group(1)).upper()
    if q_letter != letter:
        raise ValueError(f"Question letter mismatch. Expected {letter}, got {q_letter}. Question: {q}")

    a_norm = normalize_for_letter_check(a)
    if m_emp:
        first = a_norm[:1].upper()
        if first != letter:
            raise ValueError(f"Answer must start with {letter}. Got: {answer}")
    else:
        if letter not in a_norm.upper():
            raise ValueError(f"Answer must contain {letter}. Got: {answer}")


def enforce_answer_not_in_question(question: str, answer: str) -> None:
    q_norm = normalize_for_contains_check(question)
    a_norm = normalize_for_contains_check(answer)
    if a_norm and a_norm in q_norm:
        raise ValueError("Answer must not be contained in the question.")


def enforce_single_word_answer(answer: str) -> None:
    # Hyphenated words ("hip-hop") count as one.
    if len(answer.split()) > 1:
        raise ValueError(
            f"Answer must be a single word. Got: '{answer}'. "
            "Do not just cut it down: pick a different one-word answer and write its clue."
        )


def enforce_clue_length(question: str) -> None:
    clue = re.sub(r"^\s*(Empieza\s+por|Contiene\s+la)\s+[A-ZÑ]\s*:\s*", "", question, flags=re.IGNORECASE).strip()
    words = len(clue.split())
    if words > MAX_CLUE_WORDS or len(clue) > MAX_CLUE_CHARS:
        raise ValueError(
            f"Clue too long: {words} words, {len(clue)} characters "
            f"(max {MAX_CLUE_WORDS} words, {MAX_CLUE_CHARS} characters). "
            "Cut it to one key fact."
        )


def answer_key(answer: str) -> str:
    return normalize_for_letter_check(answer).strip().lower()


def check_structure(obj: dict) -> None:
    """Set-level shape. A failure here means the whole set has to be redone."""
    if not isinstance(obj, dict):
        raise ValueError("Expected a JSON object")
    if obj.get("id") != "set_01":
        raise ValueError("Expected id 'set_01'")

    title = obj.get("title")
    if not isinstance(title, str) or not title.strip():
        raise ValueError("Missing/invalid title")

    qs = obj.get("questions")
    if not isinstance(qs, list) or len(qs) != len(LETTERS):
        raise ValueError(f"Expected questions length {len(LETTERS)}")
    if not all(isinstance(q, dict) for q in qs):
        raise ValueError("Each question entry must be an object")

    letters = [q.get("letter") for q in qs]
    if letters != LETTERS:
        raise ValueError(f"Letters mismatch. Got {letters}")


def entry_problems(obj: dict, topics: List[str], excluded: set) -> dict:
    """Letter -> what is wrong with that entry. Each one can be fixed on its own.

    Also rewrites each valid entry's topic to its slug, in place.
    """
    allowed = {TOPIC_SLUGS[t] for t in topics}
    problems = {}
    seen = {}
    for q in obj["questions"]:
        letter = q["letter"]
        try:
            question = q.get("question")
            answer = q.get("answer")
            if not isinstance(question, str) or not isinstance(answer, str):
                raise ValueError("question and answer must be strings")

            slug = slug_for_topic(q.get("topic"))
            if slug not in allowed:
                raise ValueError(f"Topic '{slug}' is not one of today's topics")
            q["topic"] = slug

            enforce_letter_constraint(letter, question, answer)
            enforce_answer_not_in_question(question, answer)
            enforce_clue_length(question)
            enforce_single_word_answer(answer)

            key = answer_key(answer)
            if key in excluded:
                raise ValueError(f"'{answer}' was already used in a previous game")
            if key in seen:
                raise ValueError(f"'{answer}' is also the answer for {seen[key]}")
            seen[key] = letter
        except ValueError as e:
            problems[letter] = str(e)
    return problems


def past_answers_for(letter: str, bank: list) -> List[str]:
    """Past answers worth naming when asking for a new answer for this letter:
    the ones given for this letter before, and any that start with it. A clash
    with any other past answer is still caught by entry_problems."""
    idx = LETTERS.index(letter)
    out = set()
    for entry in bank:
        answers = entry.get("answers", [])
        if idx < len(answers):
            out.add(answers[idx])
        out.update(a for a in answers if answer_key(a)[:1].upper() == letter)
    return sorted(out, key=str.lower)


# Past answers go in the generation prompt only. Input tokens are cheap (~$0.007
# for the whole bank); extra calls are not (~$0.08 each, mostly reasoning).
# Without the list the first draft reused ~18 of 25 answers, which then needed
# a large repair call. Whatever still clashes is caught in code and only those
# letters go back to the model (build_repair_prompt). The validator doesn't
# need the list.
def build_generation_prompt(today_local: date, game_no: int, topics: List[str], excluded_answers: set = None) -> str:
    letters_str = ", ".join(LETTERS)
    # The model writes the slug directly, so the file is ready for the app.
    topics_with_slugs = "\n".join(f'- {t} → "{TOPIC_SLUGS[t]}"' for t in topics)
    slugs_str = ", ".join(f'"{TOPIC_SLUGS[t]}"' for t in topics)

    excluded_section = ""
    if excluded_answers:
        excluded_section = f"""
PALABRAS PROHIBIDAS (ya usadas en partidas anteriores, NO las uses como respuesta):
[{', '.join(sorted(excluded_answers))}]
"""

    return f"""
Genera un set diario de Pasalacabra en español (es-ES).

REQUISITOS:
- Devuelve SOLO JSON válido (sin Markdown, sin comentarios).
- Debe haber exactamente {len(LETTERS)} preguntas, una por letra.
- Letras exactas y en este orden: [{letters_str}]
- Formato EXACTO por entrada:
  {{ "letter": "A", "topic": "cine", "difficulty": "easy", "question": "Empieza por A: ...", "answer": "..." }}
- Usa solo estos prefijos:
  - "Empieza por X:"  (y la respuesta DEBE empezar por X)
  - "Contiene la X:"  (y la respuesta DEBE contener X)
- La respuesta NO debe aparecer dentro de la pregunta.
- Cada pregunta debe tener UNA única respuesta inequívoca (sin ambigüedades).
- Cada respuesta es UNA SOLA PALABRA, sin espacios ni artículo, con tildes correctas si aplican.
  - No vale "agujero negro", "clave de sol" ni "El rey león". Tampoco recortarlas
    ("agujero"): elige otra respuesta que sea de una palabra por sí misma.
  - De una persona, solo el apellido o nombre por el que se la conoce ("Velázquez").
- Respuestas de palabras en español.
- No repitas respuestas entre letras.

TEMAS (usa SOLO estos 3, con su etiqueta exacta):
{topics_with_slugs}

CAMPO "topic":
- Cada entrada DEBE llevar "topic" con una de estas etiquetas exactas: {slugs_str}
- La etiqueta debe ser el tema real de esa pregunta, no un tema al azar.
- Si una pregunta encaja en dos temas, elige el más específico.
- Reparte las preguntas entre los 3 temas de forma razonablemente equilibrada.

LONGITUD DE LA PISTA (muy importante: las preguntas se leen en voz alta contra reloj):
- Pistas breves: entre {TARGET_CLUE_WORDS} palabras, NUNCA más de {MAX_CLUE_WORDS} (sin contar "Empieza por X:").
- Estilo definición de diccionario, no una pregunta: "Luna de Saturno con géiseres de hielo.", no "¿Qué luna de Saturno...?".
- UN solo dato clave por pista. No encadenes datos con comas o "y"; nada de fechas, cifras ni subordinadas de relleno.
- La letra ya acota la respuesta: la pista solo tiene que ser inequívoca JUNTO CON la letra, no por sí sola.
- Bien:
  - "Empieza por D: En fútbol, jugador que ocupa la punta del ataque."
  - "Empieza por F: Isla canaria cuya capital es Puerto del Rosario."
  - "Empieza por D: Obra pictórica compuesta por dos paneles."
- Mal (demasiado larga):
  - "Empieza por A: Técnica de grabado en la que se dibuja con una punta sobre una plancha metálica barnizada y luego se usa un ácido para morder las líneas descubiertas."
  - Mejor: "Empieza por A: Técnica de grabado que usa ácido sobre una plancha de metal."

DIFICULTAD (es un juego de saber: nada de adivinanzas infantiles):
- FÁCIL ("easy"): la sabe cualquiera que haya pasado por el instituto.
  Ej.: "Empieza por C: Capital de Australia." → Canberra
- MEDIA ("medium"): la sabe un adulto culto, que lee y sigue la actualidad, aunque no se estudie en el instituto.
  Ej.: "Empieza por E: Pueblo de la Italia antigua que influyó en Roma." → etruscos
- DIFÍCIL ("hard"): hace falta formación universitaria o de especialista.
  Ej.: "Empieza por H: Hueso del cuello con forma de herradura." → hioides
- Los ejemplos son solo de estilo: no uses esas respuestas.
- Reparto del set: entre {EASY_RANGE[0]} y {EASY_RANGE[1]} fáciles, entre {HARD_RANGE[0]} y {HARD_RANGE[1]} difíciles y el resto medias.
- Marca cada entrada con su "difficulty". Si dudas entre dos niveles, cuéntala como
  la más difícil, y si así te pasas de difíciles, cámbiala por una pregunta más fácil.
- Evita las respuestas más repetidas de cada letra, pero una pregunta fácil debe seguir siendo fácil.
{excluded_section}
METADATOS:
- id: "set_01"
- title: "Pasalacabra {today_local.isoformat()} · No. {game_no}"
- questions: array con las {len(LETTERS)} entradas.

Devuelve un objeto JSON con:
{{
  "id": "set_01",
  "title": "...",
  "questions": [ ... ]
}}
""".strip()


def build_ai_validator_prompt(today_local: date, game_no: int, topics: List[str], obj: dict) -> str:
    topics_str = ", ".join(topics)
    slugs_str = ", ".join(f'"{TOPIC_SLUGS[t]}"' for t in topics)

    return f"""
Eres un editor/validador de preguntas tipo Pasalacabra (es-ES).

Tu tarea con este JSON:
1) Detecta errores semánticos o ambigüedades (solo una respuesta posible).
2) Verifica que la respuesta NO esté contenida en la pregunta.
3) Verifica que la letra y el prefijo ("Empieza por"/"Contiene la") sean correctos.
4) Verifica que todas las preguntas sean SOLO de estos temas: {topics_str}.
4b) Verifica que CADA entrada lleve "topic" con una de estas etiquetas: {slugs_str},
   y que la etiqueta corresponda de verdad al tema de esa pregunta. Corrige la
   etiqueta si está mal puesta.
5) Verifica la dificultad de cada pregunta y corrige su "difficulty" si está mal:
   - "easy": la sabe cualquiera que haya pasado por el instituto.
   - "medium": la sabe un adulto culto, que lee y sigue la actualidad, aunque no se estudie en el instituto.
   - "hard": hace falta formación universitaria o de especialista.
   Si una pregunta es una adivinanza infantil (la sabría un niño), cámbiala por otra.
   Debe haber entre {EASY_RANGE[0]} y {EASY_RANGE[1]} "easy" y entre {HARD_RANGE[0]} y {HARD_RANGE[1]} "hard"; el resto "medium".
   Si no se cumple, sustituye preguntas por otras del nivel que falte.
6) Cada respuesta es UNA SOLA PALABRA, sin espacios, con tildes correctas. Si alguna tiene
   más de una, no la recortes: sustituye la pregunta por otra con respuesta de una palabra.
7) Respuestas de palabras en español.
8) Pistas breves: entre {TARGET_CLUE_WORDS} palabras, NUNCA más de {MAX_CLUE_WORDS} (sin contar el prefijo),
   con un solo dato clave y estilo definición. Si alguna es más larga, acórtala;
   nunca alargues una pista para corregir otra cosa.

Si TODO está bien: responde exactamente con "OK" (sin comillas, sin texto extra).
Si hay CUALQUIER problema: devuelve SOLO el JSON corregido completo (sin Markdown, sin explicación),
manteniendo:
- id = "set_01"
- title = "Pasalacabra {today_local.isoformat()} · No. {game_no}"
- mismas letras y orden exacto: {LETTERS}
- mismas reglas de letras/prefijos
- el campo "topic" en TODAS las entradas, con una de: {slugs_str}
- temas SOLO dentro de: {topics_str}

JSON a revisar:
{json.dumps(obj, ensure_ascii=False)}
""".strip()


def build_repair_prompt(topics: List[str], obj: dict, problems: dict, bank: list) -> str:
    """Ask for new entries for the listed letters only."""
    slugs_str = ", ".join(f'"{TOPIC_SLUGS[t]}"' for t in topics)
    by_letter = {q["letter"]: q for q in obj["questions"]}

    blocks = []
    for letter, problem in problems.items():
        used = past_answers_for(letter, bank)
        blocks.append(
            f"- Letra {letter}\n"
            f"  Entrada actual: {json.dumps(by_letter[letter], ensure_ascii=False)}\n"
            f"  Problema: {problem}\n"
            f"  Ya usadas en partidas anteriores (no las repitas): [{', '.join(used)}]"
        )
    kept = [q.get("answer") for q in obj["questions"] if q["letter"] not in problems]

    return f"""
Corrige un set de Pasalacabra (es-ES). Escribe una entrada NUEVA solo para estas letras:

{chr(10).join(blocks)}

Respuestas que ya están en el set (no las repitas): [{', '.join(str(a) for a in kept)}]

REGLAS para cada entrada nueva:
- "question" empieza por "Empieza por X:" (la respuesta DEBE empezar por X)
  o por "Contiene la X:" (la respuesta DEBE contener X).
- La respuesta NO debe aparecer dentro de la pregunta.
- UNA única respuesta inequívoca. Respuesta de UNA SOLA PALABRA, sin espacios, en español, con tildes.
- Pista breve: entre {TARGET_CLUE_WORDS} palabras, NUNCA más de {MAX_CLUE_WORDS} (sin contar el prefijo).
  Un solo dato clave, estilo definición. Si el problema es la longitud, acorta la pista.
- "topic": una de {slugs_str}, la del tema real de la pregunta.
- Dificultad fácil (la sabe cualquiera que haya pasado por el instituto) o media
  (la sabe un adulto culto, aunque no se estudie en el instituto), salvo que el
  problema pida otra cosa. Indícala en "difficulty".

Devuelve SOLO JSON válido (sin Markdown), una entrada por cada letra pedida:
{{ "questions": [ {{ "letter": "X", "topic": "...", "difficulty": "easy", "question": "...", "answer": "..." }} ] }}
""".strip()


def call_openai_json(client: OpenAI, prompt: str) -> dict:
    resp = client.responses.create(
        model=MODEL,
        input=prompt,
    )
    text = (resp.output_text or "").strip()
    if not text:
        raise RuntimeError("Empty response from OpenAI")
    return json.loads(text)


def call_openai_text(client: OpenAI, prompt: str) -> str:
    resp = client.responses.create(model=MODEL, input=prompt)
    return (resp.output_text or "").strip()


def generate_once(client: OpenAI, today_local: date, game_no: int, topics: List[str], excluded_answers: set = None) -> dict:
    prompt = build_generation_prompt(today_local, game_no, topics, excluded_answers)
    return call_openai_json(client, prompt)


def ai_validate_or_fix(
    client: OpenAI, today_local: date, game_no: int, topics: List[str], obj: dict
) -> dict:
    prompt = build_ai_validator_prompt(today_local, game_no, topics, obj)
    out = call_openai_text(client, prompt)
    if out.strip() == "OK":
        return obj
    return json.loads(out)


def repair_until_clean(client: OpenAI, obj: dict, topics: List[str], excluded: set, bank: list) -> None:
    """Fix bad entries in place by asking for those letters only, instead of
    throwing the whole set away."""
    for round_no in range(MAX_REPAIRS + 1):
        problems = entry_problems(obj, topics, excluded)
        if not problems:
            return
        if round_no == MAX_REPAIRS:
            break
        print(f"[repair {round_no + 1}/{MAX_REPAIRS}] " + "; ".join(f"{l}: {p}" for l, p in problems.items()))
        reply = call_openai_json(client, build_repair_prompt(topics, obj, problems, bank))
        new_entries = reply.get("questions", []) if isinstance(reply, dict) else []
        by_letter = {q.get("letter"): q for q in new_entries if isinstance(q, dict)}
        for i, q in enumerate(obj["questions"]):
            if q["letter"] in problems and q["letter"] in by_letter:
                obj["questions"][i] = {**by_letter[q["letter"]], "letter": q["letter"]}
    raise ValueError(f"Still invalid after {MAX_REPAIRS} repairs: {problems}")


def log_difficulty(obj: dict) -> None:
    """Print the model's own easy/medium/hard counts, and drop any label that
    is not one of LEVELS so the file only holds clean values."""
    counts = {lvl: 0 for lvl in LEVELS}
    for q in obj["questions"]:
        level = str(q.get("difficulty", "")).strip().lower()
        if level in LEVELS:
            q["difficulty"] = level
            counts[level] += 1
        else:
            q.pop("difficulty", None)
    unlabelled = len(obj["questions"]) - sum(counts.values())
    summary = ", ".join(f"{n} {lvl}" for lvl, n in counts.items())
    print(f"Difficulty (model's own labels): {summary}" + (f", {unlabelled} unlabelled" if unlabelled else ""))
    if not (EASY_RANGE[0] <= counts["easy"] <= EASY_RANGE[1] and HARD_RANGE[0] <= counts["hard"] <= HARD_RANGE[1]):
        print(f"WARNING: outside the target of {EASY_RANGE[0]}-{EASY_RANGE[1]} easy and {HARD_RANGE[0]}-{HARD_RANGE[1]} hard.")


def set_path_for(day: date) -> str:
    return os.path.join(DEFAULT_SETS_DIR, f"{day.isoformat()}.json")


def write_set(path: str, obj: dict) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, indent=2)
        f.write("\n")


def load_answer_bank(path: str, max_entries: int = BANK_MAX_ENTRIES) -> list:
    if not os.path.exists(path):
        return []
    try:
        with open(path, "r", encoding="utf-8") as f:
            bank = json.load(f)
        return bank[-max_entries:]
    except (json.JSONDecodeError, TypeError):
        print(f"WARNING: Could not parse {path}, starting with empty bank.")
        return []


def get_excluded_answers(bank: list) -> set:
    excluded = set()
    for entry in bank:
        for ans in entry.get("answers", []):
            excluded.add(normalize_for_letter_check(ans).strip().lower())
    return excluded


def update_answer_bank(
    bank_path: str, today: date, game_no: int, obj: dict, max_entries: int = BANK_MAX_ENTRIES
) -> None:
    bank = load_answer_bank(bank_path, max_entries)
    answers = [q["answer"] for q in obj["questions"]]
    bank.append({
        "date": today.isoformat(),
        "game_no": game_no,
        "answers": answers,
    })
    bank = bank[-max_entries:]
    with open(bank_path, "w", encoding="utf-8") as f:
        json.dump(bank, f, ensure_ascii=False, indent=2)
        f.write("\n")


def generate_for(client: OpenAI, today_local: date) -> None:
    game_no = game_number_for_today(today_local)
    topics = random.sample(TOPICS, 3)

    bank = load_answer_bank(DEFAULT_BANK_PATH)
    excluded = get_excluded_answers(bank)
    if excluded:
        print(f"Loaded {len(excluded)} excluded answers from {len(bank)} previous set(s).")

    last_err = None
    obj = None

    for attempt in range(1, MAX_PASSES + 1):
        try:
            obj = generate_once(client, today_local, game_no, topics, excluded)
            check_structure(obj)
            repair_until_clean(client, obj, topics, excluded, bank)

            obj2 = ai_validate_or_fix(client, today_local, game_no, topics, obj)
            if obj2 is not obj:
                check_structure(obj2)
                repair_until_clean(client, obj2, topics, excluded, bank)

            obj = obj2
            break

        except Exception as e:
            last_err = e
            print(f"[attempt {attempt}/{MAX_PASSES}] error: {e}")
            obj = None

    if obj is None:
        raise RuntimeError(f"Failed to generate a valid set after {MAX_PASSES} passes: {last_err}")

    # The model is asked for id "set_01" (what the prompts and validator check);
    # the file on disk is named after its day.
    obj["id"] = f"es-{today_local.isoformat()}"
    log_difficulty(obj)
    path = set_path_for(today_local)
    write_set(path, obj)
    update_answer_bank(DEFAULT_BANK_PATH, today_local, game_no, obj)
    print(f"Wrote {path} with title: {obj.get('title')}")
    print(f"Updated answer bank at {DEFAULT_BANK_PATH}")
    print(f"Topics used: {', '.join(topics)}")


def days_to_generate() -> List[date]:
    """Today and tomorrow, whichever have no set yet.

    Sets are made a day ahead so the next game is already deployed when
    midnight comes. Today is included so a failed run heals itself the next
    time the job runs. TARGET_DATE=YYYY-MM-DD regenerates exactly that day.
    """
    override = os.getenv("TARGET_DATE")
    if override:
        return [date.fromisoformat(override)]
    today = date.today()
    return [d for d in (today, today + timedelta(days=1)) if not os.path.exists(set_path_for(d))]


def main() -> None:
    days = days_to_generate()
    if not days:
        print("Today's and tomorrow's sets already exist. Nothing to do.")
        return

    api_key = os.getenv("OPENAI_KEY") or os.getenv("OPENAI_API_KEY")
    if not api_key:
        raise RuntimeError("Missing OPENAI_KEY or OPENAI_API_KEY in environment.")

    client = OpenAI(api_key=api_key)
    for day in days:
        generate_for(client, day)


if __name__ == "__main__":
    main()
