"""Generates random fictional policies, runs the real pipeline (no cache, real Groq), compares to the known truth.
If output were hardcoded these would all come back identical. Usage: python verify_not_hardcoded.py [N]"""
import random, string, sys, tempfile
from pathlib import Path
import fitz
import config, extract

N = int(sys.argv[1]) if len(sys.argv) > 1 else 5
FIRST = ["Asha", "Ravi", "Meena", "Kiran", "Lakshmi", "Suresh", "Divya", "Anil", "Geeta", "Mohan"]
LAST = ["Rao", "Devi", "Naik", "Patil", "Reddy", "Yadav", "Kumar", "Shetty", "Joshi", "Das"]
INS = ["Sunrise Mutual", "GreenField Health", "Lotus Assurance", "Riverbank Care", "Hilltop Insurance"]

def make():
    t = {"name": f"{random.choice(FIRST)} {random.choice(LAST)}",
         "insurer": random.choice(INS),
         "policy": "".join(random.choices(string.ascii_uppercase, k=3)) + "-" + str(random.randint(100000, 999999)),
         "phone": str(random.choice("6789")) + "".join(random.choices(string.digits, k=9)),
         "sum": random.choice([100000, 200000, 300000, 750000, 1000000]),
         "d": random.randint(1, 28), "m": random.randint(1, 12)}
    t["start"] = f"{t['d']:02d}/{t['m']:02d}/2099"; t["end"] = f"{t['d']:02d}/{t['m']:02d}/2100"
    text = (f"POLICY SCHEDULE\nInsurer: {t['insurer']}\nPolicy Holder: {t['name']}\nPolicy No: {t['policy']}\n"
            f"Mobile: {t['phone']}\nSum Insured: {t['sum']}\nPolicy Period: {t['start']} to {t['end']}\n")
    return t, text

config.CACHE_DIR = Path(tempfile.mkdtemp())
ok = bad = 0
for i in range(N):
    t, text = make()
    pdf = Path(tempfile.mkdtemp()) / "r.pdf"
    d = fitz.open(); d.new_page().insert_textbox(fitz.Rect(40, 40, 550, 800), text, fontsize=12); d.save(pdf)
    r = extract.extract_document(pdf, use_cache=False)
    y, mo = t["start"][3:5], t["start"][:2]
    checks = {"policy": r.get("policy_or_card_number") == t["policy"],
              "phone": str(r.get("phone", "")).endswith(t["phone"]),
              "insurer": r.get("insurer_or_scheme") == t["insurer"],
              "sum": str(r.get("sum_insured")).split(".")[0] == str(t["sum"]),
              "start": r.get("policy_start") == f"2099-{t['m']:02d}-{t['d']:02d}"}
    good = all(checks.values()); ok += good; bad += not good
    print(f"#{i+1} run={r['run_id']} truth={t['policy']} got={r.get('policy_or_card_number')} "
          f"{'PASS' if good else 'FAIL ' + str([k for k, v in checks.items() if not v])}")
print(f"{ok}/{N} matched ground truth")
