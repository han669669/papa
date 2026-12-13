FROM public.ecr.aws/lambda/python:3.13

# Tesseract reads the label's words back (tools/label_read.py). It comes from Amazon Linux's SPAL repository, with its
# English and French language data. The engine is pinned to 5.5.1, the version the check was measured on; the build
# fails on another version, or when a language is missing.
RUN dnf install -y spal-release \
 && dnf install -y tesseract-5.5.1 tesseract-langpack-eng tesseract-langpack-fra \
 && dnf clean all \
 && tesseract --version 2>&1 | grep -q "^tesseract 5\.5\.1" \
 && tesseract --list-langs | grep -qx eng \
 && tesseract --list-langs | grep -qx fra

COPY requirements.txt ${LAMBDA_TASK_ROOT}/
RUN pip install --no-cache-dir --only-binary=:all: -r ${LAMBDA_TASK_ROOT}/requirements.txt

COPY handler.py ${LAMBDA_TASK_ROOT}/
# The picture tools ported from a11-adgen (docs/plans/2026-12-05-engine-port.md).
COPY tools ${LAMBDA_TASK_ROOT}/tools
COPY fonts ${LAMBDA_TASK_ROOT}/fonts

CMD ["handler.lambda_handler"]
