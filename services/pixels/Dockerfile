FROM public.ecr.aws/lambda/python:3.13

# Tesseract reads the label's words back (tools/label_read.py). It comes from Amazon Linux's SPAL repository, with its
# English and French language data. The build fails when the engine or a language is missing.
RUN dnf install -y spal-release \
 && dnf install -y tesseract tesseract-langpack-eng tesseract-langpack-fra \
 && dnf clean all \
 && tesseract --version \
 && tesseract --list-langs | grep -qx eng \
 && tesseract --list-langs | grep -qx fra

COPY requirements.txt ${LAMBDA_TASK_ROOT}/
RUN pip install --no-cache-dir --only-binary=:all: -r ${LAMBDA_TASK_ROOT}/requirements.txt

COPY handler.py ${LAMBDA_TASK_ROOT}/
# The picture tools ported from a11-adgen (docs/plans/2026-12-05-engine-port.md).
COPY tools ${LAMBDA_TASK_ROOT}/tools
COPY fonts ${LAMBDA_TASK_ROOT}/fonts

CMD ["handler.lambda_handler"]
