"""Controlled India-oriented fixtures. Never connects to external job portals or mail.
Run with an existing Mailpit binary: python scripts/career_ops_lab.py --mailpit PATH.
The two identities are fictional, non-routable and never for real applications.
"""
import argparse
import hashlib
import json
import re
import secrets
import smtplib
import socket
import subprocess
import tempfile
import time
from email.message import EmailMessage
from pathlib import Path
from urllib.request import urlopen

from pypdf import PdfWriter, PdfReader
from pypdf.generic import DictionaryObject, NameObject, DecodedStreamObject

PROFILES = [
    {"name":"TEST Candidate A","email":"candidate-a@example.test","role":"Data Engineer",
     "city":"Pune","experience_years":4,"skills":["Python","SQL","Spark","Airflow"],
     "current_ctc_inr":1200000,"expected_ctc_inr":1800000,"notice_days":30},
    {"name":"TEST Candidate B","email":"candidate-b@example.test","role":"Data Scientist",
     "city":"Mumbai","experience_years":3,"skills":["Python","SQL","scikit-learn"],
     "current_ctc_inr":900000,"expected_ctc_inr":1400000,"notice_days":60},
]

def free_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1",0))
        return sock.getsockname()[1]

def make_pdf(profile, path):
    lines = ["SYNTHETIC RESUME - LOCAL TEST ONLY",profile["name"],profile["email"],
             profile["role"]+" | "+profile["city"],
             "Experience: "+str(profile["experience_years"])+" years (fictional)",
             "Skills: "+", ".join(profile["skills"]),
             "Not a genuine candidate or application document."]
    writer=PdfWriter()
    page=writer.add_blank_page(612,792)
    page[NameObject("/Resources")]=DictionaryObject({NameObject("/Font"):DictionaryObject({
        NameObject("/F1"):DictionaryObject({NameObject("/Type"):NameObject("/Font"),
        NameObject("/Subtype"):NameObject("/Type1"),NameObject("/BaseFont"):NameObject("/Helvetica")})})})
    stream=DecodedStreamObject()
    parts=["BT /F1 13 Tf 48 735 Td 24 TL"]
    for line in lines:
        line=line.replace("\\","\\\\").replace("(","\\(").replace(")","\\)")
        parts.append("("+line+") Tj T*")
    stream.set_data((" ".join(parts)+" ET").encode("ascii"))
    page[NameObject("/Contents")]=writer._add_object(stream)
    with path.open("wb") as file: writer.write(file)
    text=PdfReader(path).pages[0].extract_text()
    assert profile["email"] in text and profile["role"] in text
    return hashlib.sha256(path.read_bytes()).hexdigest()

def main():
    parser=argparse.ArgumentParser()
    parser.add_argument("--mailpit",required=True)
    parser.add_argument("--output",default="private/career-ops-lab/fixtures")
    args=parser.parse_args()
    root=Path(args.output); root.mkdir(parents=True,exist_ok=True)
    manifests=[]
    for i,profile in enumerate(PROFILES,1):
        path=root/f"sample-{i}.pdf"
        manifests.append({**profile,"resume":path.name,"sha256":make_pdf(profile,path)})
    (root/"profiles.json").write_text(json.dumps(manifests,indent=2)+"\n")
    http,smtp=free_port(),free_port()
    while http==smtp:smtp=free_port()
    with tempfile.TemporaryDirectory() as tmp:
        proc=subprocess.Popen([str(Path(args.mailpit).resolve()),"--listen",f"127.0.0.1:{http}",
            "--smtp",f"127.0.0.1:{smtp}","--database",str(Path(tmp)/"mail.sqlite"),
            "--smtp-allowed-recipients",r"@example\.test$","--smtp-disable-rdns",
            "--disable-version-check","--quiet"],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
        base=f"http://127.0.0.1:{http}"
        def get(path):
            with urlopen(base+path,timeout=2) as res: return json.load(res)
        try:
            for _ in range(60):
                try: get("/api/v1/messages");break
                except OSError: time.sleep(.05)
            else: raise RuntimeError("Mailpit did not start")
            issued={}
            def issue(recipient):
                request_id=secrets.token_hex(8)
                code=f"{secrets.randbelow(1000000):06d}"
                issued[request_id]={"recipient":recipient,"code":code,"expires":time.monotonic()+60,"used":False}
                msg=EmailMessage()
                msg["From"]="verification@example.test"; msg["To"]=recipient
                msg["Subject"]="Synthetic verification "+request_id
                msg.set_content("Test verification code: "+code+"\nLocal fixture only.")
                with smtplib.SMTP("127.0.0.1",smtp,timeout=3) as client: client.send_message(msg)
                return request_id
            def retrieve(recipient,request_id):
                messages=get("/api/v1/messages")["messages"]
                matches=[m for m in messages if m["Subject"]=="Synthetic verification "+request_id
                     and any(x["Address"]==recipient for x in m["To"])
                     and m["From"]["Address"]=="verification@example.test"]
                if len(matches)!=1: return None
                detail=get("/api/v1/message/"+matches[0]["ID"])
                return re.search(r"Test verification code: (\d{6})",detail["Text"]).group(1)
            def verify(recipient,request_id,code):
                entry=issued[request_id]
                if entry["used"] or entry["expires"]<time.monotonic() or entry["recipient"]!=recipient or entry["code"]!=code:
                    return False
                entry["used"]=True
                return True
            a,b=(p["email"] for p in PROFILES)
            ra=issue(a); rb=issue(b)
            ca=retrieve(a,ra); cb=retrieve(b,rb)
            assert ca is not None and cb is not None
            assert retrieve(b,ra) is None
            assert not verify(b,ra,ca)
            assert not verify(a,ra,"invalid")
            assert verify(a,ra,ca)
            assert not verify(a,ra,ca)
            issued[rb]["expires"]=time.monotonic()-1
            assert not verify(b,rb,cb)
            rb2=issue(b); assert verify(b,rb2,retrieve(b,rb2))
            # A confirmation email from the controlled fixture, not an employer.
            msg=EmailMessage(); msg["From"]="fixture@example.test"; msg["To"]=a
            msg["Subject"]="Synthetic application receipt"; msg.set_content("Fixture receipt only.")
            with smtplib.SMTP("127.0.0.1",smtp,timeout=3) as client: client.send_message(msg)
            assert any(m["Subject"]==msg["Subject"] and any(t["Address"]==a for t in m["To"])
                       for m in get("/api/v1/messages")["messages"])
            print(json.dumps({"profiles":len(manifests),"pdfs_text_checked":len(manifests),
                "smtp_api_test":"passed","verification_cases":["correct code","wrong recipient",
                "wrong code","replay","expired code","new request","receipt email"],
                "real_accounts_created":0,"external_email_sent":0,"limitations":"local SMTP/API and synthetic verification logic; not Career-Ops login integration"},indent=2))
        finally:
            proc.terminate();proc.wait(timeout=10)

if __name__=="__main__":main()
