"""Generate a daily English question set for the pasalacabra-reddit (Devvit) app.

This is a standalone duplicate of generate_daily_set.py. It does NOT touch the
Spanish pipeline or its answer bank. Differences from the Spanish generator:

- English content, 26 letters A-Z (no Ñ).
- Emits the Reddit app's `QA` schema: each entry is
  { "letter", "mode": "starts"|"contains", "question", "answer", "alt"? }
  with PLAIN clue text (no "Empieza por"/"Starts with" prefix baked in — the
  client renders the prefix itself).
- Writes a DATED file at `daily/<date>.json`, where <date> is the *next* UTC day
  (generate-ahead) so it is ready well before the app fetches it at 06:00 UTC.
- Tracks its own answer history in scripts/used_answers_en.json.
"""

import json
import os
import random
import re
import unicodedata
from datetime import date, timedelta
from typing import List

from openai import OpenAI

# 26-letter English alphabet, in order. Must match the Reddit app's LETTERS
# (src/shared/letters.ts).
LETTERS = [
    "A", "B", "C", "D", "E", "F", "G", "H", "I", "J", "K", "L", "M",
    "N", "O", "P", "Q", "R", "S", "T", "U", "V", "W", "X", "Y", "Z",
]

MODES = ("starts", "contains")

TOPICS = [
    "Astronomy", "Biology", "Music", "Sport", "Science", "Film",
    "History", "Geography", "Art", "Folklore", "Culture", "Food",
    "Animals", "Technology", "Literature",
]

MODEL = os.getenv("OPENAI_MODEL", "gpt-6.2-sol")  # gpt-5 shut down 2026-12-11
MAX_PASSES = 3  # generate -> AI validate/fix -> re-validate
MAX_REPAIRS = 3  # rounds of "rewrite just these letters" before starting over
BANK_PATH = os.getenv("REDDIT_BANK_PATH", "scripts/used_answers_en.json")
BANK_MAX_ENTRIES = 60

# Clue length. Clues are read aloud against the clock, so they must be short.
# Sets made with gpt-5 had a median of 10 words, with 95% at 14 or fewer;
# gpt-6.2-sol wrote 16-17 (as full "What ...?" questions) when not told
# otherwise. The prompts aim for 6-12 words; longer clues go back for a
# rewrite. These caps reject only ~2% of the gpt-5 clues.
TARGET_CLUE_WORDS = "6-12"
MAX_CLUE_WORDS = 15
MAX_CLUE_CHARS = 100

# Difficulty mix per set; medium is the rest. The prompts define each level
# by who would know the answer: easy = anyone who went through high school,
# medium = a well-read adult, hard = university or specialist. The model
# labels each entry; the counts are logged, and the label is dropped before
# writing because the Reddit app's QA schema has no such field.
EASY_RANGE = (12, 14)
HARD_RANGE = (2, 3)
LEVELS = ("easy", "medium", "hard")


def target_date() -> date:
    """The UTC day this set is FOR. We generate a day ahead so the file is
    ready before the app fetches it at 06:00 UTC on that day. Override with
    REDDIT_TARGET_DATE=YYYY-MM-DD for manual/backfill runs."""
    override = os.getenv("REDDIT_TARGET_DATE")
    if override:
        return date.fromisoformat(override)
    return date.today() + timedelta(days=1)


def out_path(for_date: date) -> str:
    override = os.getenv("REDDIT_SET_PATH")
    if override:
        return override
    return f"daily/{for_date.isoformat()}.json"


def strip_accents(s: str) -> str:
    return "".join(
        c for c in unicodedata.normalize("NFD", s)
        if unicodedata.category(c) != "Mn"
    )


def normalize_for_letter_check(s: str) -> str:
    return strip_accents(s.strip())


def normalize_for_contains_check(s: str) -> str:
    s = strip_accents(s.lower())
    s = re.sub(r"[^\w\s]", " ", s, flags=re.UNICODE)
    s = re.sub(r"\s+", " ", s).strip()
    return s


def enforce_letter_constraint(letter: str, mode: str, question: str, answer: str) -> None:
    q = question.strip()
    a = answer.strip()
    if not q or not a:
        raise ValueError("Empty question/answer")
    if mode not in MODES:
        raise ValueError(f"mode must be one of {MODES}. Got: {mode!r}")

    # Clue text must NOT carry a "Starts with X:" / "Contains X:" prefix — the
    # client adds it. Reject if the model baked one in.
    if re.match(r"^\s*(starts?\s+with|contains?)\s+[A-Z]\s*:", q, flags=re.IGNORECASE):
        raise ValueError(f"Question must be plain clue text with no prefix. Got: {q}")

    a_norm = normalize_for_letter_check(a).upper()
    if mode == "starts":
        if a_norm[:1] != letter:
            raise ValueError(f"mode 'starts' but answer does not start with {letter}. Got: {answer}")
    else:
        if letter not in a_norm:
            raise ValueError(f"mode 'contains' but answer does not contain {letter}. Got: {answer}")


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
    clue = question.strip()
    words = len(clue.split())
    if words > MAX_CLUE_WORDS or len(clue) > MAX_CLUE_CHARS:
        raise ValueError(
            f"Clue too long: {words} words, {len(clue)} characters "
            f"(max {MAX_CLUE_WORDS} words, {MAX_CLUE_CHARS} characters). "
            "Cut it to one key fact."
        )


def answer_key(answer: str) -> str:
    return normalize_for_letter_check(answer).lower()


def check_structure(obj: dict) -> None:
    """Set-level shape. A failure here means the whole set has to be redone."""
    if not isinstance(obj, dict):
        raise ValueError("Expected a JSON object")
    if not isinstance(obj.get("id"), str) or not obj["id"].strip():
        raise ValueError("Missing/invalid id")

    qs = obj.get("questions")
    if not isinstance(qs, list) or len(qs) != len(LETTERS):
        raise ValueError(f"Expected questions length {len(LETTERS)}, got {len(qs) if isinstance(qs, list) else 'n/a'}")
    if not all(isinstance(q, dict) for q in qs):
        raise ValueError("Each question entry must be an object")

    letters = [q.get("letter") for q in qs]
    if letters != LETTERS:
        raise ValueError(f"Letters mismatch or wrong order. Got {letters}")


def entry_problems(obj: dict, excluded: set) -> dict:
    """Letter -> what is wrong with that entry. Each one can be fixed on its own."""
    problems = {}
    seen = {}
    for q in obj["questions"]:
        letter = q["letter"]
        try:
            mode = q.get("mode")
            question = q.get("question")
            answer = q.get("answer")
            if not all(isinstance(x, str) for x in (mode, question, answer)):
                raise ValueError("Each entry must have string mode/question/answer")

            alt = q.get("alt")
            if alt is not None and not (isinstance(alt, list) and all(isinstance(x, str) for x in alt)):
                raise ValueError("'alt' must be an array of strings when present")

            enforce_letter_constraint(letter, mode, question, answer)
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
# Without the list the first draft reused ~18 of 26 answers, which then needed
# a large repair call. Whatever still clashes is caught in code and only those
# letters go back to the model (build_repair_prompt). The validator doesn't
# need the list.
def build_generation_prompt(topics: List[str], excluded_answers: set = None) -> str:
    letters_str = ", ".join(LETTERS)
    topics_str = ", ".join(topics)

    excluded_section = ""
    if excluded_answers:
        excluded_section = (
            "\nFORBIDDEN ANSWERS (already used in previous games, do NOT reuse):\n"
            f"[{', '.join(sorted(excluded_answers))}]\n"
        )

    return f"""
Generate a daily English trivia set for the word game "Pasalacabra".

REQUIREMENTS:
- Return ONLY valid JSON (no Markdown, no comments).
- Exactly {len(LETTERS)} questions, one per letter.
- Letters exactly, in this order: [{letters_str}]
- EXACT shape per entry:
  {{ "letter": "A", "mode": "starts", "difficulty": "easy", "question": "...", "answer": "..." }}
- "mode" is either:
  - "starts"   -> the answer MUST start with that letter
  - "contains" -> the answer MUST contain that letter (use when a natural
                  "starts with" clue is hard for that letter, e.g. X)
- The "question" is PLAIN clue text ONLY. Do NOT prefix it with
  "Starts with X:" or "Contains X:" — the app adds that itself.
- The answer MUST NOT appear inside the question.
- Each question must have ONE unambiguous answer.
- Every answer is ONE SINGLE WORD: no spaces, no leading article.
  - Not "latent heat", "yellow card" or "The Third Man". Do not cut them down
    either ("heat"): pick another answer that is one word in its own right.
  - For a person, only the surname or name they are known by ("Hemingway").
- Do NOT repeat an answer across letters.
- Optional: include "alt": ["..."] with common acceptable alternate spellings
  or short forms (e.g. "hippo" for "hippopotamus").

TOPICS (use ONLY these 3): {topics_str}

CLUE LENGTH (very important: clues are read aloud against the clock):
- Short clues: {TARGET_CLUE_WORDS} words, NEVER more than {MAX_CLUE_WORDS}.
- Dictionary-definition style, not a question: "Old English hero who defeats
  the monster Grendel.", not "What Old English hero...?".
- ONE key fact per clue. Do not chain facts with commas or "and"; no dates,
  figures or filler clauses.
- The letter already narrows the answer: the clue only has to be unambiguous
  TOGETHER WITH the letter, not on its own.
- Good:
  - "Old English hero who defeats the monster Grendel."
  - "Japanese art of formal flower arranging."
  - "Long narrative poem celebrating heroic deeds."
- Bad (too long):
  - "What common name is shared by three species of large flightless birds
    native to New Guinea and nearby regions and known for their helmetlike crests?"
  - Better: "Large flightless bird of New Guinea with a helmet-like crest."

DIFFICULTY (this is a knowledge game: no children's riddles):
- EASY ("easy"): anyone who went through high school knows it.
  E.g. "Capital city of Australia." -> Canberra
- MEDIUM ("medium"): a well-read adult who follows culture and the news knows
  it, even though it isn't taught in school.
  E.g. "Beat Generation author of On the Road." -> Kerouac
- HARD ("hard"): you need a university education or specialist knowledge.
  E.g. "Horseshoe-shaped bone in the neck." -> hyoid
- The examples only show the style: do not use those answers.
- Set mix: {EASY_RANGE[0]}-{EASY_RANGE[1]} easy, {HARD_RANGE[0]}-{HARD_RANGE[1]} hard, the rest medium.
- Label each entry with its "difficulty". If unsure between two levels, count
  it as the harder one, and if that puts you over on hard, swap it for an
  easier question.
- Avoid the most repeated stock answer for each letter, but an easy question
  must stay easy.
{excluded_section}
Return a JSON object shaped exactly:
{{
  "id": "set-daily",
  "questions": [ ... ]
}}
""".strip()


def build_ai_validator_prompt(topics: List[str], obj: dict) -> str:
    topics_str = ", ".join(topics)

    return f"""
You are an editor/validator for "Pasalacabra" English trivia questions.

Check this JSON:
1) No semantic errors or ambiguity (exactly one correct answer each).
2) The answer is NOT contained in the question text.
3) "mode" is correct: "starts" => answer starts with the letter; "contains" =>
   answer contains the letter. The question is PLAIN clue text with NO prefix.
4) All questions are ONLY from these topics: {topics_str}.
5) Check each question's difficulty and fix its "difficulty" label if wrong:
   - "easy": anyone who went through high school knows it.
   - "medium": a well-read adult knows it, even though it isn't taught in school.
   - "hard": you need a university education or specialist knowledge.
   If a question is a children's riddle (a child would know it), replace it.
   There must be {EASY_RANGE[0]}-{EASY_RANGE[1]} "easy" and {HARD_RANGE[0]}-{HARD_RANGE[1]} "hard"; the rest "medium".
   If not, replace questions with ones of the missing level.
6) Every answer is ONE SINGLE WORD (no spaces), correct English spelling. If one has
   more, do not cut it down: replace the question with one whose answer is one word.
7) Short clues: {TARGET_CLUE_WORDS} words, NEVER more than {MAX_CLUE_WORDS}, one key fact,
   definition style (not a "What ...?" question). Shorten any that are longer;
   never lengthen a clue to fix something else.

If EVERYTHING is fine: reply exactly "OK" (no quotes, no extra text).
If there is ANY problem: return ONLY the corrected full JSON (no Markdown, no
explanation), keeping:
- the same "id"
- the same 26 letters in exact order: {LETTERS}
- the same schema/rules
- topics ONLY within: {topics_str}

JSON to review:
{json.dumps(obj, ensure_ascii=False)}
""".strip()


def build_repair_prompt(topics: List[str], obj: dict, problems: dict, bank: list) -> str:
    """Ask for new entries for the listed letters only."""
    topics_str = ", ".join(topics)
    by_letter = {q["letter"]: q for q in obj["questions"]}

    blocks = []
    for letter, problem in problems.items():
        used = past_answers_for(letter, bank)
        blocks.append(
            f"- Letter {letter}\n"
            f"  Current entry: {json.dumps(by_letter[letter], ensure_ascii=False)}\n"
            f"  Problem: {problem}\n"
            f"  Already used in previous games (do NOT reuse): [{', '.join(used)}]"
        )
    kept = [q.get("answer") for q in obj["questions"] if q["letter"] not in problems]

    return f"""
Fix a "Pasalacabra" English trivia set. Write a NEW entry for these letters only:

{chr(10).join(blocks)}

Answers already in the set (do NOT reuse): [{', '.join(str(a) for a in kept)}]

RULES for each new entry:
- "mode" is "starts" (answer MUST start with the letter) or "contains"
  (answer MUST contain the letter).
- "question" is PLAIN clue text, with no "Starts with X:" / "Contains X:" prefix.
- The answer MUST NOT appear inside the question.
- ONE unambiguous answer, ONE SINGLE WORD (no spaces), correct English spelling.
- Short clue: {TARGET_CLUE_WORDS} words, NEVER more than {MAX_CLUE_WORDS}. One key fact,
  definition style. If the problem is length, shorten the clue.
- Topic: one of {topics_str}.
- Easy (anyone who went through high school knows it) or medium (a well-read
  adult knows it, even though it isn't taught in school), unless the problem
  asks otherwise.
- Optional "alt": ["..."] with common acceptable alternate spellings.

Return ONLY valid JSON (no Markdown), one entry per requested letter:
{{ "questions": [ {{ "letter": "X", "mode": "starts", "question": "...", "answer": "..." }} ] }}
""".strip()


def call_openai_json(client: OpenAI, prompt: str) -> dict:
    resp = client.responses.create(model=MODEL, input=prompt)
    text = (resp.output_text or "").strip()
    if not text:
        raise RuntimeError("Empty response from OpenAI")
    return json.loads(text)


def call_openai_text(client: OpenAI, prompt: str) -> str:
    resp = client.responses.create(model=MODEL, input=prompt)
    return (resp.output_text or "").strip()


def generate_once(client: OpenAI, topics: List[str], excluded_answers: set = None) -> dict:
    return call_openai_json(client, build_generation_prompt(topics, excluded_answers))


def ai_validate_or_fix(client: OpenAI, topics: List[str], obj: dict) -> dict:
    out = call_openai_text(client, build_ai_validator_prompt(topics, obj))
    if out.strip() == "OK":
        return obj
    return json.loads(out)


def repair_until_clean(client: OpenAI, obj: dict, topics: List[str], excluded: set, bank: list) -> None:
    """Fix bad entries in place by asking for those letters only, instead of
    throwing the whole set away."""
    for round_no in range(MAX_REPAIRS + 1):
        problems = entry_problems(obj, excluded)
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
            excluded.add(normalize_for_letter_check(ans).lower())
    return excluded


def log_and_drop_difficulty(obj: dict) -> None:
    """Print the model's own easy/medium/hard counts, then remove the label:
    the Reddit app's QA schema has no such field."""
    counts = {lvl: 0 for lvl in LEVELS}
    for q in obj["questions"]:
        level = str(q.pop("difficulty", "")).strip().lower()
        if level in LEVELS:
            counts[level] += 1
    unlabelled = len(obj["questions"]) - sum(counts.values())
    summary = ", ".join(f"{n} {lvl}" for lvl, n in counts.items())
    print(f"Difficulty (model's own labels): {summary}" + (f", {unlabelled} unlabelled" if unlabelled else ""))
    if not (EASY_RANGE[0] <= counts["easy"] <= EASY_RANGE[1] and HARD_RANGE[0] <= counts["hard"] <= HARD_RANGE[1]):
        print(f"WARNING: outside the target of {EASY_RANGE[0]}-{EASY_RANGE[1]} easy and {HARD_RANGE[0]}-{HARD_RANGE[1]} hard.")


def write_set(path: str, obj: dict) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, indent=2)
        f.write("\n")


def update_answer_bank(bank_path: str, for_date: date, obj: dict, max_entries: int = BANK_MAX_ENTRIES) -> None:
    bank = load_answer_bank(bank_path, max_entries)
    answers = [q["answer"] for q in obj["questions"]]
    bank.append({"date": for_date.isoformat(), "answers": answers})
    bank = bank[-max_entries:]
    with open(bank_path, "w", encoding="utf-8") as f:
        json.dump(bank, f, ensure_ascii=False, indent=2)
        f.write("\n")


def main() -> None:
    for_date = target_date()
    topics = random.sample(TOPICS, 3)

    api_key = os.getenv("OPENAI_KEY") or os.getenv("OPENAI_API_KEY")
    if not api_key:
        raise RuntimeError("Missing OPENAI_KEY or OPENAI_API_KEY in environment.")

    client = OpenAI(api_key=api_key)

    bank = load_answer_bank(BANK_PATH)
    excluded = get_excluded_answers(bank)
    if excluded:
        print(f"Loaded {len(excluded)} excluded answers from {len(bank)} previous set(s).")

    set_id = f"set-{for_date.isoformat()}"
    last_err = None
    obj = None

    for attempt in range(1, MAX_PASSES + 1):
        try:
            obj = generate_once(client, topics, excluded)
            obj["id"] = set_id
            check_structure(obj)
            repair_until_clean(client, obj, topics, excluded, bank)

            obj2 = ai_validate_or_fix(client, topics, obj)
            if obj2 is not obj:
                obj2["id"] = set_id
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

    log_and_drop_difficulty(obj)
    path = out_path(for_date)
    write_set(path, obj)
    update_answer_bank(BANK_PATH, for_date, obj)
    print(f"Wrote {path} (id: {obj['id']}) for {for_date.isoformat()}")
    print(f"Updated answer bank at {BANK_PATH}")
    print(f"Topics used: {', '.join(topics)}")


if __name__ == "__main__":
    main()
