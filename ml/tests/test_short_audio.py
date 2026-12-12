import threading
from unittest.mock import Mock

import numpy as np
import pytest

from stt import SAMPLE_RATE, SpeechRecognizer


@pytest.mark.parametrize("ms,short", [(500, True), (1200, True), (1220, False)])
def test_utterance_boundaries(ms, short):
    recognizer = SpeechRecognizer.__new__(SpeechRecognizer)
    recognizer._lock = threading.Lock()
    recognizer.device = "cpu"
    recognizer.model = Mock()
    recognizer.model.transcribe.return_value = ([], None)
    samples = np.full(ms * 16, 8192, dtype="<i2")
    result = recognizer.transcribe(samples.tobytes(), "Тема")
    call = recognizer.model.transcribe.call_args
    pad = SAMPLE_RATE // 5 if short else 0
    np.testing.assert_array_equal(call.args[0], np.pad(samples / 32768, pad))
    assert call.kwargs["initial_prompt"] == (None if short else "Тема")
    assert result.audio_sec == ms / 1000
