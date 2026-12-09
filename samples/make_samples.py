"""Generate the fictional sample documents in this folder (samples 4-11).

    ocr/.venv/bin/python samples/make_samples.py

Every person, number, hospital and insurer here is made up. The set covers the paths the
app must handle: text PDFs with tables, a long multi-page policy wording, scanned PDFs (no
text layer), phone photos (rotated, noisy), a government scheme card, and a LIFE policy
(which does not pay hospital bills) next to a hospital bill.
Ground-truth questions for these files are in eval/cases.json.
"""
import io
import random
from pathlib import Path

import pymupdf
from PIL import Image, ImageDraw, ImageFilter, ImageEnhance

OUT = Path(__file__).parent
A4 = pymupdf.paper_rect("a4")
BANNER = '<p style="color:#b00000;font-size:8pt">SYNTHETIC SAMPLE - FICTIONAL DATA - NOT A REAL DOCUMENT</p>'
CSS = """
body { font-family: sans-serif; font-size: 9.5pt; line-height: 1.35; }
h1 { font-size: 14pt; margin: 4pt 0; } h2 { font-size: 11.5pt; margin: 8pt 0 3pt; }
table { border-collapse: collapse; width: 100%; margin: 3pt 0; }
td { border: 0.6pt solid #555; padding: 2pt 4pt; vertical-align: top; text-align: left; }
td.h { background: #e8e8e8; font-weight: bold; }
p { margin: 3pt 0; } li { margin: 1pt 0; }
"""


def table(rows, header=None):
    # bold <td>, not <th>: PyMuPDF's HTML layout shifts the columns of rows after a <th> row
    h = "<tr>" + "".join(f'<td class="h">{c}</td>' for c in header) + "</tr>" if header else ""
    body = "".join("<tr>" + "".join(f"<td>{c}</td>" for c in r) + "</tr>" for r in rows)
    return f"<table>{h}{body}</table>"


def pdf(pages_html):
    doc = pymupdf.open()
    for html in pages_html:
        page = doc.new_page(width=A4.width, height=A4.height)
        spare, _ = page.insert_htmlbox(A4 + (36, 36, -36, -36), BANNER + html, css=CSS)
        assert spare >= 0, "page content does not fit"
    return doc


def save_pdf(name, pages_html):
    doc = pdf(pages_html)
    doc.save(OUT / name)
    return doc


def page_images(doc, dpi):
    for page in doc:
        pix = page.get_pixmap(dpi=dpi)
        yield Image.frombytes("RGB", (pix.width, pix.height), pix.samples)


def scanned(img, rng, angle):
    """Photocopy look: grey, slightly rotated, speckled, a little blurred."""
    g = img.convert("L").rotate(angle, resample=Image.BICUBIC, expand=True, fillcolor=255)
    g = ImageEnhance.Contrast(g).enhance(1.25).filter(ImageFilter.GaussianBlur(0.6))
    px = g.load()
    for _ in range(g.width * g.height // 400):
        px[rng.randrange(g.width), rng.randrange(g.height)] = rng.choice((0, 80, 160))
    return g


def save_scanned_pdf(name, doc, rng):
    out = pymupdf.open()
    for i, img in enumerate(page_images(doc, 150)):
        s = scanned(img, rng, angle=rng.uniform(-1.5, 1.5) + (0.8 if i else 0))
        buf = io.BytesIO()
        s.save(buf, "JPEG", quality=70)
        page = out.new_page(width=A4.width, height=A4.height)
        page.insert_image(page.rect, stream=buf.getvalue())
    out.save(OUT / name)  # image only: no text layer, so the OCR path must read it


def phone_photo(img, rng, angle):
    """Phone photo of paper on a table: rotated, uneven light, noise, JPEG."""
    w, h = img.size
    canvas = Image.new("RGB", (int(w * 1.12), int(h * 1.1)), (120, 95, 70))  # wooden table
    canvas.paste(img, (int(w * 0.06), int(h * 0.05)))
    canvas = canvas.rotate(angle, resample=Image.BICUBIC, expand=False, fillcolor=(120, 95, 70))
    shade = Image.new("L", canvas.size, 0)
    d = ImageDraw.Draw(shade)
    for i in range(canvas.width):  # light falls off to one side
        d.line([(i, 0), (i, canvas.height)], fill=int(70 * i / canvas.width))
    canvas = Image.composite(Image.new("RGB", canvas.size, (0, 0, 0)), canvas, shade.point(lambda v: v // 2))
    canvas = canvas.filter(ImageFilter.GaussianBlur(0.8))
    px = canvas.load()
    for _ in range(canvas.width * canvas.height // 250):
        x, y = rng.randrange(canvas.width), rng.randrange(canvas.height)
        r, g, b = px[x, y]
        n = rng.randint(-35, 35)
        px[x, y] = (max(0, min(255, r + n)), max(0, min(255, g + n)), max(0, min(255, b + n)))
    return canvas


def save_photo(name, doc, rng, angle, page=0, dpi=120):
    img = list(page_images(doc, dpi))[page]
    phone_photo(img, rng, angle).save(OUT / name, "JPEG", quality=72)


# ---------------------------------------------------------------------------------------------
# Case B: family floater policy (multi-page wording with tables) + knee replacement + dengue
# ---------------------------------------------------------------------------------------------
FLOATER = [
    "<h1>DEMO BHARAT GENERAL INSURANCE LTD (FICTIONAL)</h1>"
    "<p><b>Demo Suraksha Family Floater Policy</b> &mdash; Policy Schedule</p>"
    + table([
        ["Policy Number", "DBG/FF/2026/77812"],
        ["Policyholder", "Lakshmi Devi Demo"],
        ["Address", "H.No 4-12, Demo Village, Demo Mandal, Andhra Pradesh"],
        ["Mobile", "91234 56780"],
        ["Plan", "Demo Suraksha Family Floater"],
        ["Policy Type", "Health insurance - family floater (first policy with us, no previous insurance)"],
        ["Policy Period", "01/04/2026 to 31/03/2027"],
        ["Sum Insured (floater)", "Rs. 3,00,000 for the whole family per policy year"],
        ["Annual Premium", "Rs. 18,450 (including GST)"],
        ["Nominee", "Venkat Rao Demo (Spouse)"],
        ["Third Party Administrator (TPA)", "Demo HealthAssist TPA Pvt Ltd"],
        ["24x7 Toll-free Helpline", "1800-555-0199"],
        ["Claims e-mail", "claims@demohealthassist.example"],
    ])
    + "<h2>Insured Members</h2>"
    + table([
        ["1", "Lakshmi Devi Demo", "Self", "52", "DBG-M-1001"],
        ["2", "Venkat Rao Demo", "Spouse", "56", "DBG-M-1002"],
        ["3", "Priya Demo", "Daughter", "24", "DBG-M-1003"],
    ], header=["#", "Name", "Relation", "Age at entry", "Member ID"])
    + "<p>Pre-existing diseases declared in the proposal: Venkat Rao Demo - Osteoarthritis of both knees (since 2021). "
      "No other member declared any disease.</p>",

    "<h2>SECTION 1. BENEFITS (all limits are per policy year, within the Sum Insured)</h2>"
    + table([
        ["1.1", "In-patient hospitalisation (minimum 24 hours)", "Covered up to Sum Insured"],
        ["1.2", "Room rent (normal ward / single room)", "Up to 1% of Sum Insured per day (Rs. 3,000 per day)"],
        ["1.3", "ICU / ICCU charges", "Up to 2% of Sum Insured per day (Rs. 6,000 per day)"],
        ["1.4", "Pre-hospitalisation expenses", "30 days before admission"],
        ["1.5", "Post-hospitalisation expenses", "60 days after discharge"],
        ["1.6", "Day care procedures (less than 24 hours)", "Covered, list in Annexure II"],
        ["1.7", "Road ambulance", "Up to Rs. 2,000 per hospitalisation"],
        ["1.8", "Cataract surgery", "Up to Rs. 25,000 per eye, per policy year"],
        ["1.9", "AYUSH treatment (in-patient)", "Up to Rs. 20,000 per policy year"],
    ], header=["Clause", "Benefit", "Limit"])
    + "<h2>SECTION 2. CO-PAYMENT</h2>"
      "<p>2.1 A co-payment of 20% applies to every admissible claim of an insured member who was older than 60 years "
      "at entry. For members aged 60 years or below at entry there is no co-payment.</p>"
      "<h2>SECTION 3. PROPORTIONATE DEDUCTION</h2>"
      "<p>3.1 If the insured person stays in a room or ICU whose rent per day is higher than the limit in clause 1.2 or 1.3, "
      "all associated medical expenses (room, ICU, doctor and surgeon fees, nursing, operation theatre, investigations) are "
      "paid only in the same proportion as the eligible rent per day bears to the actual rent per day. "
      "Medicines, consumables and implants are NOT reduced proportionately.</p>"
      "<p>3.2 Example: eligible room rent Rs. 3,000, actual Rs. 4,000: associated expenses are paid at 75%.</p>",

    "<h2>SECTION 4. WAITING PERIODS</h2>"
    + table([
        ["4.1", "Initial waiting period", "30 days from the first policy start date, for all illnesses except accidents"],
        ["4.2", "Specific illnesses and procedures", "24 months: cataract, hernia, kidney and gall bladder stones, "
                                                     "joint replacement surgery (knee or hip), varicose veins, sinusitis"],
        ["4.3", "Pre-existing diseases (declared or not)", "36 months of continuous cover"],
    ], header=["Clause", "Waiting period", "Rule"])
    + "<p>4.4 Claims for the conditions above are not payable during the waiting period, even if the treatment is "
      "medically necessary.</p>"
      "<h2>SECTION 5. EXCLUSIONS (not payable)</h2><ol>"
      "<li>Maternity, childbirth and pregnancy-related expenses, including caesarean section</li>"
      "<li>Cosmetic or plastic surgery unless needed after an accident</li>"
      "<li>Obesity and weight-control treatment</li>"
      "<li>Self-inflicted injury and treatment for alcohol or drug abuse</li>"
      "<li>Experimental or unproven treatment</li>"
      "<li>Out-patient (OPD) consultations and medicines not followed by admission</li>"
      "<li>Spectacles, contact lenses and hearing aids</li>"
      "<li>Non-medical items listed in Annexure I (registration fee, toiletries, attendant kit, food for attendant)</li>"
      "</ol>",

    "<h2>SECTION 6. HOW TO CLAIM</h2>"
      "<p><b>6.1 Cashless (network hospital):</b> show the health card at the hospital insurance desk. Inform the TPA at "
      "least 48 hours before a planned admission, and within 24 hours of an emergency admission.</p>"
      "<p><b>6.2 Reimbursement:</b> inform the TPA within 24 hours of admission and submit the documents below within "
      "30 days of discharge.</p>"
      "<p><b>6.3 Documents for a reimbursement claim:</b></p><ol>"
      "<li>Duly filled and signed claim form</li><li>Original discharge summary</li>"
      "<li>Original final hospital bill with item-wise break-up, and payment receipts</li>"
      "<li>Investigation reports (blood tests, scans) with the doctor's prescription for them</li>"
      "<li>Pharmacy bills with prescriptions</li><li>Photo ID and address proof (KYC) of the proposer</li>"
      "<li>Cancelled cheque or bank passbook copy of the proposer</li></ol>"
      "<h2>SECTION 7. GRIEVANCES</h2>"
      "<p>Call the toll-free helpline 1800-555-0199 or write to care@demobharat.example. If not resolved in 15 days, "
      "you may approach the Insurance Ombudsman.</p>"
      "<h2>ANNEXURE I - NON-MEDICAL ITEMS (not payable)</h2>"
    + table([["Registration / admission fee", "Toiletries and baby food"], ["Attendant kit and attendant food", "Telephone and TV charges"]]),
]

KNEE = [
    "<h1>DEMO SUNRISE ORTHO HOSPITAL - DISCHARGE SUMMARY</h1>"
    + table([
        ["Patient", "Venkat Rao Demo", "Age / Sex", "56 / Male"],
        ["IP No.", "SOH-IP-26-0912", "Insurance", "Demo Bharat General, DBG/FF/2026/77812, member DBG-M-1002"],
        ["Admission", "05/09/2026", "Discharge", "10/09/2026"],
        ["Room", "Single room, Rs. 3,000 per day", "Consultant", "Dr. K. Demo (Orthopaedics)"],
    ])
    + "<h2>Diagnosis</h2><p>Primary osteoarthritis, right knee, grade IV (Kellgren-Lawrence). Known case of bilateral "
      "knee osteoarthritis for 5 years (since 2021), on painkillers.</p>"
      "<h2>Procedure</h2><p>Right total knee replacement (TKR) on 06/09/2026 under spinal anaesthesia. Implant: "
      "cemented knee prosthesis.</p>"
      "<h2>Course and condition at discharge</h2><p>Uneventful recovery. Walking with walker. Stable.</p>"
      "<h2>Advice</h2><p>Physiotherapy daily for 6 weeks. Review after 2 weeks for suture removal.</p>",

    "<h1>DEMO SUNRISE ORTHO HOSPITAL - FINAL BILL No. SOH/26/5531</h1>"
    + table([
        ["Room charges (single room, 5 days x Rs. 3,000)", "15,000"],
        ["Surgeon and anaesthetist fees", "60,000"],
        ["Operation theatre charges", "35,000"],
        ["Knee implant (prosthesis)", "1,10,000"],
        ["Medicines and consumables", "38,500"],
        ["Investigations (X-ray, blood tests, ECG)", "12,000"],
        ["Physiotherapy in hospital", "6,000"],
        ["Non-medical items (registration, attendant kit)", "2,500"],
        ["<b>TOTAL BILL AMOUNT</b>", "<b>Rs. 2,79,000</b>"],
    ], header=["Item", "Amount (Rs.)"])
    + "<p>Payment mode: paid by patient (reimbursement claim to be filed).</p>",
]

DENGUE_BILL = [
    "<h1>DEMO LIFELINE HOSPITAL - FINAL BILL No. DLH/26/8820</h1>"
    + table([
        ["Patient", "Priya Demo, 24 / F"],
        ["Insurance", "Demo Bharat General, member DBG-M-1003"],
        ["Admission / Discharge", "12/10/2026 to 17/10/2026"],
        ["Diagnosis", "Dengue fever with thrombocytopenia"],
    ])
    + "<h2>Bill details</h2>"
    + table([
        ["ICU charges (2 days x Rs. 7,500)", "15,000"],
        ["Ward room charges (3 days x Rs. 2,500)", "7,500"],
        ["Doctor visit fees", "8,000"],
        ["Investigations (platelet counts, NS1 antigen)", "9,500"],
        ["Medicines and IV fluids", "12,400"],
        ["Platelet transfusion", "6,000"],
        ["Non-medical items (registration, toiletries)", "1,100"],
        ["<b>TOTAL</b>", "<b>Rs. 59,500</b>"],
    ], header=["Item", "Amount (Rs.)"]),
]

DENGUE_DISCHARGE = [
    "<h1>DEMO LIFELINE HOSPITAL - DISCHARGE SUMMARY</h1>"
    "<p><b>Patient:</b> Priya Demo &nbsp; <b>Age/Sex:</b> 24/F &nbsp; <b>IP No:</b> DLH-26-4410</p>"
    "<p><b>Admitted:</b> 12/10/2026 &nbsp; <b>Discharged:</b> 17/10/2026</p>"
    "<p><b>Diagnosis:</b> Dengue fever (NS1 antigen positive) with thrombocytopenia. Lowest platelet count "
    "18,000 /cumm on 13/10/2026.</p>"
    "<p><b>Course:</b> Admitted to ICU for 2 days for low platelets and warning signs; one unit of platelets "
    "transfused. Shifted to ward on 14/10/2026. Platelets rose to 1,10,000 /cumm at discharge.</p>"
    "<p><b>Condition at discharge:</b> Afebrile, stable.</p>"
    "<p><b>Advice:</b> Oral fluids, repeat platelet count after 3 days. No known previous illness.</p>",
]

# ---------------------------------------------------------------------------------------------
# Case C: LIFE insurance policy (no hospital cover) - the mismatch staff will meet in the field
# ---------------------------------------------------------------------------------------------
LIFE = [
    "<h1>DEMO JEEVAN LIFE INSURANCE CO. LTD (FICTIONAL)</h1>"
    "<p><b>Demo Guaranteed Income Plan</b> - a non-linked, non-participating individual savings LIFE insurance plan</p>"
    "<h2>Policy Schedule</h2>"
    + table([
        ["Policy Number", "DJL-55120934"],
        ["Policyholder and Life Assured", "Suresh Babu Demo, age 34"],
        ["Mobile", "98480 22311"],
        ["Policy Commencement Date", "15/02/2025"],
        ["Policy Term", "12 years"],
        ["Premium Paying Term", "8 years"],
        ["Annual Premium", "Rs. 60,000"],
        ["Maturity Date", "15/02/2037"],
        ["Sum Assured on Death", "Rs. 6,00,000"],
        ["Guaranteed Income (after maturity)", "Rs. 45,000 per year for 15 years"],
        ["Nominee", "Anitha Demo (Wife)"],
        ["Customer care (toll free)", "1800-222-0101"],
    ]),

    "<h2>PART C - BENEFITS</h2>"
    "<p><b>C1 Death benefit:</b> If the Life Assured dies during the policy term while the policy is in force, the "
    "Sum Assured on Death (the higher of 10 times the annual premium, or 105% of premiums paid) is paid to the nominee "
    "and the policy ends.</p>"
    "<p><b>C2 Income benefit:</b> If the Life Assured is alive at the end of the policy term and all premiums are paid, "
    "the Guaranteed Income is paid every year for 15 years starting one year after the Maturity Date.</p>"
    "<p><b>C3 Return of premium:</b> At the end of the income period, the total of the annual premiums paid is returned.</p>"
    "<p><b>C4 Riders:</b> No rider has been opted for under this policy.</p>"
    "<p>This plan does not provide hospitalisation, surgery or medical-expense benefits.</p>"
    "<h2>PART D - PREMIUMS AND GRACE PERIOD</h2>"
    "<p>D1 Grace period: 30 days for yearly premiums. If a premium is not paid by the end of the grace period, the "
    "policy lapses. A lapsed policy can be revived within 5 years from the first unpaid premium.</p>"
    "<h2>PART E - CLAIMS</h2>"
    "<p>E1 Death claim documents: claim form, death certificate, policy document, nominee's photo ID and bank details, "
    "and medical records for deaths within 3 years of the policy start.</p>"
    "<p>E2 Free look period: 30 days from receipt of the policy document.</p>",
]

HOSPITAL_BILL_LIFE = [
    "<h1>DEMO GENERAL HOSPITAL - FINAL BILL No. DGH/26/1209</h1>"
    + table([
        ["Patient", "Suresh Babu Demo, 34 / M"],
        ["Admission / Discharge", "02/11/2026 to 05/11/2026"],
        ["Diagnosis", "Acute gastroenteritis with dehydration"],
        ["Ward", "General ward, Rs. 1,500 per day"],
    ])
    + "<h2>Bill details</h2>"
    + table([
        ["Ward charges (3 days x Rs. 1,500)", "4,500"],
        ["Doctor fees", "3,000"],
        ["IV fluids and medicines", "6,200"],
        ["Investigations", "2,800"],
        ["<b>TOTAL</b>", "<b>Rs. 16,500</b>"],
    ], header=["Item", "Amount (Rs.)"]),
]

# ---------------------------------------------------------------------------------------------
# Case D: government scheme card (photo) + scheme benefits + scanned cataract discharge
# ---------------------------------------------------------------------------------------------
SCHEME_CARD = [
    "<div style='border:2pt solid #1a5e20;padding:10pt;width:420pt'>"
    "<h1 style='color:#1a5e20'>DEMO AROGYA RAKSHA SCHEME</h1>"
    "<p>Government health assurance scheme (FICTIONAL) - Family Health Card</p>"
    + table([
        ["Card No.", "ARS-AP-2025-004417"],
        ["Head of family", "Gangamma Demo"],
        ["Family members", "Gangamma Demo (Self, 61); Ramaiah Demo (Husband, 64); Ravi Demo (Son, 30)"],
        ["Coverage", "Rs. 5,00,000 per family per year, cashless"],
        ["Valid till", "31/03/2027"],
        ["Scheme helpline", "104 (toll free)"],
    ])
    + "</div>",
]

SCHEME_BENEFITS = [
    "<h1>DEMO AROGYA RAKSHA SCHEME (FICTIONAL) - BENEFITS AT A GLANCE</h1>"
    "<ol>"
    "<li>Cover of Rs. 5,00,000 per family per year for secondary and tertiary hospitalisation.</li>"
    "<li>Completely cashless and paperless at empanelled hospitals (government and private). The beneficiary pays "
    "nothing for treatment covered by the scheme package.</li>"
    "<li>All pre-existing diseases are covered from day one. There is no waiting period and no age limit.</li>"
    "<li>Treatment is paid as fixed packages. Cataract surgery (per eye) package: Rs. 12,000, including lens and "
    "3 days of post-operative medicines.</li>"
    "<li>Pre-hospitalisation 3 days and post-hospitalisation 15 days (medicines and tests) are included in the package.</li>"
    "<li>Show the family health card or Aadhaar at the Arogyamitra desk of the empanelled hospital.</li>"
    "<li>Not covered: out-patient treatment, cosmetic surgery, fertility treatment, organ transplant drugs after 1 year, "
    "treatment at non-empanelled hospitals except emergencies.</li>"
    "<li>Complaints: call 104 or visit the District Coordinator's office.</li>"
    "</ol>",
]

CATARACT = [
    "<h1>DEMO DISTRICT EYE HOSPITAL (Empanelled under Demo Arogya Raksha Scheme)</h1>"
    "<h2>DISCHARGE SUMMARY</h2>"
    "<p><b>Patient:</b> Gangamma Demo, 61/F &nbsp; <b>Scheme card:</b> ARS-AP-2025-004417</p>"
    "<p><b>Admitted:</b> 20/11/2026 &nbsp; <b>Discharged:</b> 21/11/2026</p>"
    "<p><b>Diagnosis:</b> Senile mature cataract, left eye. Type 2 diabetes for 8 years (on tablets).</p>"
    "<p><b>Procedure:</b> Left eye small incision cataract surgery (SICS) with rigid IOL implant on 20/11/2026.</p>"
    "<p><b>Package:</b> Cataract surgery per eye - claimed cashless under the scheme. Amount collected from patient: Nil.</p>"
    "<p><b>Advice:</b> Antibiotic-steroid eye drops 6 times a day, tapering over 4 weeks. Review on day 7 and day 30. "
    "Right eye cataract surgery advised after 6 weeks.</p>",
]


def reference_text(pages_html):
    """Plain text of a document as written (tables as 'cell | cell'): what the LLM judge compares with."""
    import html
    import re
    out = []
    for page in pages_html:
        t = re.sub(r"</t[dh]>\s*<t[dh][^>]*>", " | ", page)
        t = re.sub(r"<(?:/p|/h\d|/tr|/li|br|/div)[^>]*>", "\n", t)
        out.append(html.unescape(re.sub(r"<[^>]+>", "", t)).strip())
    return "\n\n".join(out)


REFERENCE_DIR = OUT.parent / "eval" / "reference"


def main():
    rng = random.Random(7)
    REFERENCE_DIR.mkdir(parents=True, exist_ok=True)
    for name, pages in [("4_family_floater_policy.pdf", FLOATER), ("5_knee_replacement_discharge_and_bill.pdf", KNEE),
                        ("6_dengue_bill_photo.jpg", DENGUE_BILL), ("7_dengue_discharge_scanned.pdf", DENGUE_DISCHARGE),
                        ("8_life_policy_synthetic.pdf", LIFE), ("9_hospital_bill_gastroenteritis.pdf", HOSPITAL_BILL_LIFE),
                        ("10_scheme_card_photo.jpg", SCHEME_CARD), ("11_scheme_benefits.pdf", SCHEME_BENEFITS),
                        ("12_cataract_discharge_scanned.pdf", CATARACT)]:
        (REFERENCE_DIR / f"{name}.txt").write_text(reference_text(pages), encoding="utf-8")
    save_pdf("4_family_floater_policy.pdf", FLOATER)
    save_pdf("5_knee_replacement_discharge_and_bill.pdf", KNEE)
    save_photo("6_dengue_bill_photo.jpg", pdf(DENGUE_BILL), rng, angle=-4)
    save_scanned_pdf("7_dengue_discharge_scanned.pdf", pdf(DENGUE_DISCHARGE), rng)
    save_pdf("8_life_policy_synthetic.pdf", LIFE)
    save_pdf("9_hospital_bill_gastroenteritis.pdf", HOSPITAL_BILL_LIFE)
    save_photo("10_scheme_card_photo.jpg", pdf(SCHEME_CARD), rng, angle=3, dpi=140)
    save_pdf("11_scheme_benefits.pdf", SCHEME_BENEFITS)
    save_scanned_pdf("12_cataract_discharge_scanned.pdf", pdf(CATARACT), rng)
    print("written:", ", ".join(sorted(p.name for p in OUT.iterdir() if p.suffix in {".pdf", ".jpg"})))


if __name__ == "__main__":
    main()
