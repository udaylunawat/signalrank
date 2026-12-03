import hashlib
from pathlib import Path
import tempfile
import unittest
from autoapply.mvp_plan import build_plan,key

class MVPPlanTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.pdf=Path(self.tmp.name)/"test.pdf"
        self.pdf.write_bytes(b"synthetic static artifact")
        self.sha=hashlib.sha256(self.pdf.read_bytes()).hexdigest()
        self.name={"label":"First name","type":"text","required":True}
        self.upload={"label":"Resume","type":"file","required":True}
        self.consent={"label":"I agree to privacy terms","type":"checkbox","required":True}
    def plan(self,fields,answers):
        return build_plan({"fields":fields},answers,self.pdf,self.sha)
    def test_minimal(self):
        p=self.plan([self.name,self.upload],{key(self.name):"Synthetic"})
        self.assertTrue(p["ready_for_review"])
        self.assertFalse(p["submission_authorized"])
    def test_required_unknown(self):
        self.assertFalse(self.plan([self.name,self.upload],{})["ready_for_review"])
    def test_consent_never_inferred(self):
        self.assertFalse(self.plan([self.name,self.upload,self.consent],{key(self.name):"Synthetic"})["ready_for_review"])
        self.assertTrue(self.plan([self.name,self.upload,self.consent],{key(self.name):"Synthetic",key(self.consent):True})["ready_for_review"])
    def test_changed_choices(self):
        f={"label":"Sponsorship required?","type":"select","required":True,"options":["Yes","No"]}
        a={key(f):"No",key(self.name):"Synthetic"}
        f["options"]=["No","Yes","Not sure"]
        self.assertFalse(self.plan([self.name,self.upload,f],a)["ready_for_review"])
    def test_duplicate_labels(self):
        self.assertFalse(self.plan([self.name,self.name,self.upload],{key(self.name):"Synthetic"})["ready_for_review"])
    def test_changed_resume(self):
        self.pdf.write_bytes(b"different")
        with self.assertRaises(ValueError):self.plan([self.name,self.upload],{key(self.name):"Synthetic"})
