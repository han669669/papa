FROM public.ecr.aws/lambda/python:3.13

COPY requirements.txt ${LAMBDA_TASK_ROOT}/
RUN pip install --no-cache-dir --only-binary=:all: -r ${LAMBDA_TASK_ROOT}/requirements.txt

COPY handler.py ${LAMBDA_TASK_ROOT}/
# The picture tools ported from a11-adgen (docs/plans/2026-12-05-engine-port.md).
COPY tools ${LAMBDA_TASK_ROOT}/tools
COPY fonts ${LAMBDA_TASK_ROOT}/fonts

CMD ["handler.lambda_handler"]
